import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import {
  extractOwnerTokenArgs,
  probeSchemaParityEndpoint,
} from "./verify-classmate-ready.mjs";

const supabaseUrl = "https://supabase.test.local";

const globalState = globalThis as typeof globalThis & {
  __parityTestCookie?: string;
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { url: "virtual:parity-cloudflare-workers", shortCircuit: true };
    }
    if (specifier === "next/headers") {
      return { url: "virtual:parity-next-headers", shortCircuit: true };
    }
    if (specifier === "next/navigation") {
      return { url: "virtual:parity-next-navigation", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "virtual:parity-cloudflare-workers") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export const env = {
          SUPABASE_URL: ${JSON.stringify(supabaseUrl)},
          SUPABASE_PUBLISHABLE_KEY: "test-publishable-key",
          SUPABASE_SECRET_KEY: "test-secret-key",
          FINALS_MAINTENANCE: "false",
        };`,
      };
    }
    if (url === "virtual:parity-next-headers") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export async function headers() {
          return new Headers(
            globalThis.__parityTestCookie
              ? { cookie: globalThis.__parityTestCookie }
              : {},
          );
        }`,
      };
    }
    if (url === "virtual:parity-next-navigation") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export function redirect(target) {
          throw new Error("Redirect: " + target);
        }`,
      };
    }
    return nextLoad(url, context);
  },
});

const {
  EXPECTED_LOCAL_MIGRATIONS,
  EXPECTED_OUT_OF_BAND_REMOTE_MIGRATIONS,
  REQUIRED_COLUMNS,
  REQUIRED_INDEXES,
  REQUIRED_RPCS,
  SchemaParityDriftError,
  checkRuntimeSchemaParity,
  runScheduledSchemaParityCheck,
} = await import("../lib/schema-parity");

function buildPassingSnapshot() {
  return {
    extensions: ["btree_gin", "plpgsql", "vector"],
    schemas: ["information_schema", "pg_catalog", "public", "study", "supabase_migrations"],
    roles: ["anon", "authenticated", "service_role"],
    migrationsTableExists: true,
    appliedMigrations: [
      ...EXPECTED_LOCAL_MIGRATIONS.map((m) => m.version),
      ...EXPECTED_OUT_OF_BAND_REMOTE_MIGRATIONS.keys(),
    ],
    functions: REQUIRED_RPCS.map((rpc) => ({
      schema: rpc.schema,
      name: rpc.name,
      signature: `${rpc.schema}.${rpc.name}(${rpc.argTypes.join(",")})`,
      argTypes: [...rpc.argTypes],
      argCount: rpc.argTypes.length,
      serviceRoleExecute: true,
      anonExecute: false,
      authenticatedExecute: false,
      publicExecute: false,
    })),
    columns: REQUIRED_COLUMNS.map((col) => ({
      schema: col.schema,
      table: col.table,
      column: col.column,
      dataType: col.dataType ?? "text",
      isGenerated: col.isGenerated ?? "NEVER",
    })),
    indexes: REQUIRED_INDEXES.map((idx) => ({
      schema: idx.schema,
      table: idx.table,
      name: idx.name,
      isValid: true,
      isReady: true,
      accessMethod: idx.accessMethod ?? "btree",
    })),
  };
}

let rpcMockMode: "healthy" | "drifted" | "missing-rpc" = "healthy";

const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const rawUrl =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  const parsed = new URL(rawUrl);
  if (parsed.origin !== supabaseUrl) {
    return originalFetch(input, init);
  }

  if (parsed.pathname === "/auth/v1/user") {
    const authHeader = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    ).get("Authorization");
    const token = authHeader?.replace(/^Bearer\s+/i, "") ?? "";
    if (token === "owner-token") {
      return Response.json({
        id: "owner-1",
        email: "owner@oucop.edu",
        email_confirmed_at: "2026-01-01T00:00:00Z",
        app_metadata: { oucop_admin: true },
      });
    }
    if (token === "student-token") {
      return Response.json({
        id: "student-1",
        email: "student@oucop.edu",
        email_confirmed_at: "2026-01-01T00:00:00Z",
        app_metadata: { oucop_admin: false },
      });
    }
    return Response.json({ message: "Invalid JWT" }, { status: 401 });
  }

  if (parsed.pathname === "/rest/v1/rpc/schema_parity_status") {
    if (rpcMockMode === "missing-rpc") {
      return Response.json(
        {
          code: "PGRST202",
          message:
            "Could not find the function public.schema_parity_status without parameters in the schema cache",
        },
        { status: 404 },
      );
    }
    const snapshot = buildPassingSnapshot();
    if (rpcMockMode === "drifted") {
      snapshot.appliedMigrations = snapshot.appliedMigrations.filter(
        (v) => v !== "202612180029" && v !== "202612180030",
      );
      snapshot.functions = snapshot.functions.filter(
        (fn) => fn.name !== "admit_rate_scopes",
      );
      snapshot.columns = snapshot.columns.filter(
        (col) => col.column !== "summary_json",
      );
      const idx = snapshot.indexes.find(
        (i) => i.name === "chunks_embedding_pharmacokinetics",
      );
      if (idx) idx.isValid = false;
    }
    return Response.json(snapshot);
  }

  return Response.json({ message: `Unexpected path ${parsed.pathname}` }, { status: 404 });
}) as typeof fetch;

try {
  const adminRoute = await import("../app/api/finals-admin/route");

  // 1. Unauthenticated caller receives HTTP 401 with zero internal schema details leaked
  globalState.__parityTestCookie = "";
  const unauthRes = await adminRoute.GET(
    new Request("https://oucop-2029.app/api/finals-admin?view=schema-parity"),
  );
  assert.equal(unauthRes.status, 401, "Unauthenticated request must return 401");
  const unauthBody = (await unauthRes.json()) as Record<string, unknown>;
  assert.equal(unauthBody.summary, undefined, "401 response must not leak schema summary");
  assert.equal(unauthBody.errors, undefined, "401 response must not leak schema errors");

  // 2. Non-owner authenticated student receives HTTP 403 with zero internal schema details leaked
  globalState.__parityTestCookie = "oucop_access=student-token";
  const studentRes = await adminRoute.GET(
    new Request("https://oucop-2029.app/api/finals-admin?view=schema-parity"),
  );
  assert.equal(studentRes.status, 403, "Non-owner request must return 403");
  const studentBody = (await studentRes.json()) as Record<string, unknown>;
  assert.equal(studentBody.summary, undefined, "403 response must not leak schema summary");
  assert.equal(studentBody.errors, undefined, "403 response must not leak schema errors");

  // 3. Authenticated owner receives HTTP 200 with parity summary when healthy
  globalState.__parityTestCookie = "oucop_access=owner-token";
  rpcMockMode = "healthy";
  const healthyRes = await adminRoute.GET(
    new Request("https://oucop-2029.app/api/finals-admin?view=schema-parity"),
  );
  assert.equal(healthyRes.status, 200, "Healthy owner check must return 200");
  assert.equal(
    healthyRes.headers.get("Cache-Control"),
    "private, no-store",
    "Parity endpoint must disable caching",
  );
  const healthyBody = (await healthyRes.json()) as {
    ok: boolean;
    rpcAvailable: boolean;
    errors: string[];
    summary: {
      localMigrationCount: number;
      checkedRpcCount: number;
      checkedColumnCount: number;
      checkedIndexCount: number;
    };
  };
  assert.equal(healthyBody.ok, true);
  assert.equal(healthyBody.rpcAvailable, true);
  assert.deepEqual(healthyBody.errors, []);
  assert.equal(healthyBody.summary.localMigrationCount, EXPECTED_LOCAL_MIGRATIONS.length);
  assert.equal(healthyBody.summary.checkedRpcCount, REQUIRED_RPCS.length);
  assert.equal(healthyBody.summary.checkedColumnCount, REQUIRED_COLUMNS.length);
  assert.equal(healthyBody.summary.checkedIndexCount, REQUIRED_INDEXES.length);

  // 4. Authenticated owner receives HTTP 503 listing exact mismatches on simulated drift
  rpcMockMode = "drifted";
  const driftedRes = await adminRoute.GET(
    new Request("https://oucop-2029.app/api/finals-admin?view=schema-parity"),
  );
  assert.equal(driftedRes.status, 503, "Drifted owner check must return 503");
  const driftedBody = (await driftedRes.json()) as {
    ok: boolean;
    rpcAvailable: boolean;
    errors: string[];
  };
  assert.equal(driftedBody.ok, false);
  assert.equal(driftedBody.rpcAvailable, true);
  assert.ok(driftedBody.errors.some((e) => e.includes("202612180029")));
  assert.ok(driftedBody.errors.some((e) => e.includes("public.admit_rate_scopes")));
  assert.ok(driftedBody.errors.some((e) => e.includes("summary_json")));
  assert.ok(
    driftedBody.errors.some((e) => e.includes("chunks_embedding_pharmacokinetics")),
  );

  // 5. Authenticated owner receives HTTP 503 when schema_parity_status RPC is missing
  rpcMockMode = "missing-rpc";
  const missingRpcRes = await adminRoute.GET(
    new Request("https://oucop-2029.app/api/finals-admin?view=schema-parity"),
  );
  assert.equal(missingRpcRes.status, 503, "Missing parity RPC must return 503");
  const missingRpcBody = (await missingRpcRes.json()) as {
    ok: boolean;
    rpcAvailable: boolean;
    errors: string[];
  };
  assert.equal(missingRpcBody.ok, false);
  assert.equal(missingRpcBody.rpcAvailable, false);
  assert.ok(
    missingRpcBody.errors.some((e) => e.includes("PGRST202")),
    "Missing RPC error must include PostgREST code",
  );

  // 6. Scheduled parity check emits structured schema_parity_drift error log and throws when failOnDrift is enabled
  const driftLogs: Array<{ level: string; event: unknown; payload: unknown }> = [];
  const mockLogger = {
    log: (event: unknown, payload: unknown) =>
      driftLogs.push({ level: "log", event, payload }),
    warn: (event: unknown, payload: unknown) =>
      driftLogs.push({ level: "warn", event, payload }),
    error: (event: unknown, payload: unknown) =>
      driftLogs.push({ level: "error", event, payload }),
  };

  const healthyCronReport = await runScheduledSchemaParityCheck({
    cron: "0 * * * *",
    rpcCaller: async () => ({ data: buildPassingSnapshot(), error: null }),
    logger: mockLogger,
    failOnDrift: true,
  });
  assert.equal(healthyCronReport.ok, true);
  assert.equal(
    driftLogs.filter((l) => l.level === "error").length,
    0,
    "Healthy scheduled check must not log schema_parity_drift",
  );

  const throwingCronReport = await runScheduledSchemaParityCheck({
    cron: "0 * * * *",
    rpcCaller: async () => {
      throw new Error("Simulated Supabase timeout");
    },
    logger: mockLogger,
  });
  assert.equal(throwingCronReport.ok, false);
  assert.equal(throwingCronReport.rpcAvailable, false);
  const errorLog = driftLogs.find(
    (l) => l.level === "error" && l.event === "schema_parity_drift",
  );
  assert.ok(errorLog, "Failed scheduled check must log schema_parity_drift");
  const payload = errorLog.payload as {
    cron: string;
    errorCount: number;
    errors: string[];
  };
  assert.equal(payload.cron, "0 * * * *");
  assert.equal(payload.errorCount, 1);
  assert.ok(payload.errors[0].includes("Simulated Supabase timeout"));

  // 6b. When failOnDrift is true, missing RPC logs schema_parity_drift and throws SchemaParityDriftError
  const failLoudMissingLogs: Array<{ level: string; event: unknown; payload: unknown }> = [];
  await assert.rejects(
    () =>
      runScheduledSchemaParityCheck({
        cron: "0 * * * *",
        failOnDrift: true,
        rpcCaller: async () => ({
          data: null,
          error: { code: "PGRST202", message: "Could not find function public.schema_parity_status" },
        }),
        logger: {
          log: (event, p) => failLoudMissingLogs.push({ level: "log", event, payload: p }),
          warn: (event, p) => failLoudMissingLogs.push({ level: "warn", event, payload: p }),
          error: (event, p) => failLoudMissingLogs.push({ level: "error", event, payload: p }),
        },
      }),
    (err: unknown) => {
      assert.ok(err instanceof SchemaParityDriftError);
      assert.equal(err.cron, "0 * * * *");
      assert.equal(err.report.rpcAvailable, false);
      assert.match(err.message, /Schema parity RPC unavailable.*PGRST202/);
      return true;
    },
  );
  assert.ok(
    failLoudMissingLogs.some((l) => l.level === "error" && l.event === "schema_parity_drift"),
    "failOnDrift missing RPC must log schema_parity_drift before throwing",
  );

  // 6c. When failOnDrift is true, detected schema drift logs schema_parity_drift and throws SchemaParityDriftError
  const failLoudDriftLogs: Array<{ level: string; event: unknown; payload: unknown }> = [];
  const driftedSnapshot = buildPassingSnapshot();
  driftedSnapshot.appliedMigrations = driftedSnapshot.appliedMigrations.filter(
    (v) => v !== "202612180031",
  );
  await assert.rejects(
    () =>
      runScheduledSchemaParityCheck({
        cron: "0 * * * *",
        failOnDrift: true,
        rpcCaller: async () => ({ data: driftedSnapshot, error: null }),
        logger: {
          log: (event, p) => failLoudDriftLogs.push({ level: "log", event, payload: p }),
          warn: (event, p) => failLoudDriftLogs.push({ level: "warn", event, payload: p }),
          error: (event, p) => failLoudDriftLogs.push({ level: "error", event, payload: p }),
        },
      }),
    (err: unknown) => {
      assert.ok(err instanceof SchemaParityDriftError);
      assert.equal(err.report.rpcAvailable, true);
      assert.equal(err.report.ok, false);
      assert.match(err.message, /Schema parity drift detected.*202612180031/);
      return true;
    },
  );
  assert.ok(
    failLoudDriftLogs.some((l) => l.level === "error" && l.event === "schema_parity_drift"),
    "failOnDrift schema drift must log schema_parity_drift before throwing",
  );

  // 7. Verify checkRuntimeSchemaParity handles invalid non-object RPC payload gracefully
  const invalidPayloadReport = await checkRuntimeSchemaParity({
    rpcCaller: async () => ({ data: null, error: null }),
  });
  assert.equal(invalidPayloadReport.ok, false);
  assert.equal(invalidPayloadReport.rpcAvailable, false);

  // 8. Verify worker/index.ts wires fail-loud runScheduledSchemaParityCheck alongside isolated runStorageGc
  const workerSource = readFileSync(
    new URL("../worker/index.ts", import.meta.url),
    "utf8",
  );
  assert.match(
    workerSource,
    /runScheduledSchemaParityCheck\(\{\s*cron:\s*controller\.cron,\s*failOnDrift:\s*true,?\s*\}\)/,
    "worker/index.ts must invoke runScheduledSchemaParityCheck with failOnDrift: true in scheduled()",
  );
  assert.match(
    workerSource,
    /finally\s*\{\s*const parityResult = await parityPromise;[\s\S]*?throw parityResult\.error;/,
    "worker/index.ts must settle parityPromise in finally and rethrow drift errors after runStorageGc finishes",
  );

  // 9. Verify verify-classmate-ready.mjs optional owner-token parity probe helpers
  assert.deepEqual(
    extractOwnerTokenArgs(["--base-url=https://oucop-2029.app"], {}),
    { ownerToken: null, remainingArgv: ["--base-url=https://oucop-2029.app"] },
  );
  assert.deepEqual(
    extractOwnerTokenArgs(
      ["--owner-token", "cli-secret", "--base-url=https://oucop-2029.app"],
      { OUCOP_OWNER_ACCESS_TOKEN: "env-secret" },
    ),
    { ownerToken: "cli-secret", remainingArgv: ["--base-url=https://oucop-2029.app"] },
  );
  assert.deepEqual(
    extractOwnerTokenArgs(["--base-url=https://oucop-2029.app"], {
      OUCOP_OWNER_ACCESS_TOKEN: "env-secret",
    }),
    { ownerToken: "env-secret", remainingArgv: ["--base-url=https://oucop-2029.app"] },
  );

  const probeOk = await probeSchemaParityEndpoint(
    "https://oucop-2029.app",
    "owner-token",
    async (url, init) => {
      assert.equal(
        String(url),
        "https://oucop-2029.app/api/finals-admin?view=schema-parity",
      );
      assert.equal(
        new Headers(init?.headers).get("Cookie"),
        "oucop_access=owner-token",
      );
      return Response.json({ ok: true, summary: { localMigrationCount: 30 } });
    },
  );
  assert.equal(probeOk.ok, true);

  await assert.rejects(
    () =>
      probeSchemaParityEndpoint(
        "https://oucop-2029.app",
        "owner-token",
        async () =>
          Response.json(
            {
              ok: false,
              errors: ["Missing applied migration 202612180030"],
            },
            { status: 503 },
          ),
      ),
    /HTTP 503.*Missing applied migration 202612180030/,
  );

  console.log(
    "Runtime schema parity checks passed (owner auth, 200/503 responses, scheduled drift logging, and classmate parity probe).",
  );
} finally {
  globalThis.fetch = originalFetch;
}
