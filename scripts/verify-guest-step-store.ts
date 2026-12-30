import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";

type QueryResult<T = Record<string, unknown>> = {
  results: T[];
  meta: { changes: number };
  success: boolean;
};

const sqlite = new DatabaseSync(":memory:");
sqlite.exec(`
  CREATE TABLE finals_guest_steps (
    session_hash TEXT NOT NULL,
    build_id TEXT NOT NULL,
    step_id TEXT NOT NULL,
    operation TEXT NOT NULL,
    continuation_hash TEXT NOT NULL,
    lease_token TEXT,
    lease_until INTEGER DEFAULT 0 NOT NULL,
    result_key TEXT,
    result_bytes INTEGER,
    expires_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(session_hash, build_id, step_id)
  );
  CREATE UNIQUE INDEX finals_guest_step_continuation
    ON finals_guest_steps (session_hash, build_id, continuation_hash);
  CREATE TABLE finals_ai_rate_counters (
    scope_key TEXT NOT NULL,
    window_start INTEGER NOT NULL,
    count INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY(scope_key, window_start)
  );
`);

function toSqliteSql(sql: string) {
  return sql.replace(/\bOFFSET\s+(\d+|\?)/gi, "LIMIT -1 OFFSET $1");
}

function executeStatement<T = Record<string, unknown>>(
  sql: string,
  values: unknown[],
): QueryResult<T> {
  const translated = toSqliteSql(sql);
  const stmt = sqlite.prepare(translated);
  const params = values.map((value) => (value === undefined ? null : value)) as (
    | string
    | number
    | bigint
    | Uint8Array
    | null
  )[];
  const returnsRows = /^\s*select\b|\breturning\b/i.test(translated);
  if (returnsRows) {
    const rows = stmt.all(...params) as T[];
    return { results: rows, meta: { changes: rows.length }, success: true };
  }
  const info = stmt.run(...params);
  return { results: [], meta: { changes: Number(info.changes) }, success: true };
}

class StubStatement {
  constructor(
    readonly sql: string,
    readonly values: unknown[] = [],
  ) {}
  bind(...args: unknown[]) {
    return new StubStatement(this.sql, args);
  }
  async all<T = Record<string, unknown>>() {
    return (await stubStudy.batch<T>([this]))[0];
  }
  run<T = Record<string, unknown>>() {
    return this.all<T>();
  }
  async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
    const row = (await this.all<T>()).results[0];
    return column
      ? ((row as Record<string, T>)?.[column] ?? null)
      : (row ?? null);
  }
}

type StubBatchLock = { readonly lockKey: string };
type StubBatchItem = StubStatement | StubBatchLock;
const observedLockKeys: string[][] = [];
let quotaLockBatches = 0;
let quotaScanQueries = 0;

function isStubBatchLock(item: StubBatchItem): item is StubBatchLock {
  return "lockKey" in item && typeof item.lockKey === "string";
}

const stubStudy = {
  prepare: (sql: string) => new StubStatement(sql),
  async batch<T = Record<string, unknown>>(items: StubBatchItem[]): Promise<QueryResult<T>[]> {
    if (!items.length) return [];
    const locks = items
      .filter(isStubBatchLock)
      .map((item) => item.lockKey);
    if (locks.length) {
      observedLockKeys.push(locks);
      if (locks.includes("quota:guest-steps")) {
        quotaLockBatches += 1;
      }
    }
    for (const item of items) {
      if (
        !isStubBatchLock(item) &&
        /\bCOUNT\s*\(\s*\*\s*\)|\bSUM\s*\(\s*COALESCE\s*\(\s*result_bytes/i.test(item.sql)
      ) {
        quotaScanQueries += 1;
      }
    }
    sqlite.exec("BEGIN");
    try {
      const out = items.map((item) =>
        isStubBatchLock(item)
          ? ({ results: [], meta: { changes: 0 }, success: true } as QueryResult<T>)
          : executeStatement<T>(item.sql, item.values),
      );
      sqlite.exec("COMMIT");
      return out;
    } catch (error) {
      sqlite.exec("ROLLBACK");
      throw error;
    }
  },
};

const r2Objects = new Map<string, string>();
const deleteCalls: string[][] = [];
let failNextDelete = false;

const stubBucket = {
  async put(key: string, value: string) {
    r2Objects.set(key, value);
  },
  async get(key: string) {
    const value = r2Objects.get(key);
    if (value === undefined) return null;
    return { text: async () => value };
  },
  async delete(keys: string | string[]) {
    const batch = Array.isArray(keys) ? [...keys] : [keys];
    assert.ok(batch.length > 0, "bucket.delete should not be called with an empty batch");
    assert.ok(batch.length <= 1_000, `bucket.delete batch size ${batch.length} exceeds R2 1,000-key limit`);
    deleteCalls.push(batch);
    if (failNextDelete) {
      failNextDelete = false;
      throw new Error("Simulated transient R2 error");
    }
    for (const key of batch) r2Objects.delete(key);
  },
};

const stubEnv: {
  FINALS_GUEST_SIGNING_KEY: string;
  FINALS_GUEST_SIGNING_KEY_PREVIOUS?: string;
  COURSE_PDFS: typeof stubBucket;
  FINALS_GUEST_STEPS_MAX_PER_SESSION?: string;
  FINALS_GUEST_STEPS_MAX_GLOBAL_ROWS?: string;
  FINALS_GUEST_STEPS_MAX_GLOBAL_BYTES?: string;
  FINALS_GUEST_STEPS_IP_PER_MINUTE?: string;
  FINALS_GUEST_STEPS_IP_PER_DAY?: string;
} = {
  FINALS_GUEST_SIGNING_KEY: "test-guest-signing-key",
  COURSE_PDFS: stubBucket,
};

let nextRpcError: { code: string; message: string } | null = null;

const stubDatabase = {
  async rpc(name: string, args: Record<string, unknown>) {
    if (nextRpcError) {
      const error = nextRpcError;
      nextRpcError = null;
      return { data: null, error };
    }
    if (name !== "admit_rate_scopes") {
      return { data: null, error: { code: "P0001", message: `Unsupported RPC: ${name}` } };
    }
    const scopes = (args.p_scopes as {
      scope_key: string;
      limit: number;
      window_start?: number;
      expires_at?: number;
    }[]) ?? [];
    const defaultWindowStart = Number(args.p_window_start);
    const defaultExpiresAt = Number(args.p_expires_at);
    const normalized = scopes
      .map((s) => ({
        scope_key: s.scope_key.trim(),
        limit: Number(s.limit),
        window_start: s.window_start !== undefined ? Number(s.window_start) : defaultWindowStart,
        expires_at: s.expires_at !== undefined ? Number(s.expires_at) : defaultExpiresAt,
      }))
      .sort((a, b) => a.scope_key.localeCompare(b.scope_key) || a.window_start - b.window_start);

    sqlite.exec("BEGIN");
    try {
      for (const scope of normalized) {
        if (scope.limit <= 0) {
          sqlite.exec("ROLLBACK");
          return { data: { admitted: false, scope: scope.scope_key }, error: null };
        }
        const existing = sqlite
          .prepare("SELECT count, expires_at FROM finals_ai_rate_counters WHERE scope_key = ? AND window_start = ?")
          .get(scope.scope_key, scope.window_start) as { count: number; expires_at: number } | undefined;
        if (existing) {
          if (existing.count >= scope.limit) {
            sqlite.exec("ROLLBACK");
            return { data: { admitted: false, scope: scope.scope_key }, error: null };
          }
          sqlite
            .prepare(
              "UPDATE finals_ai_rate_counters SET count = count + 1, expires_at = MAX(expires_at, ?) WHERE scope_key = ? AND window_start = ?",
            )
            .run(scope.expires_at, scope.scope_key, scope.window_start);
        } else {
          sqlite
            .prepare(
              "INSERT INTO finals_ai_rate_counters (scope_key, window_start, count, expires_at) VALUES (?, ?, 1, ?)",
            )
            .run(scope.scope_key, scope.window_start, scope.expires_at);
        }
      }
      sqlite.exec("COMMIT");
      return { data: { admitted: true }, error: null };
    } catch (error) {
      sqlite.exec("ROLLBACK");
      throw error;
    }
  },
};

const globalState = globalThis as unknown as {
  __verifyGuestStepEnv?: typeof stubEnv;
  __verifyGuestStepStudy?: typeof stubStudy;
  __verifyGuestStepDatabase?: typeof stubDatabase;
};
globalState.__verifyGuestStepEnv = stubEnv;
globalState.__verifyGuestStepStudy = stubStudy;
globalState.__verifyGuestStepDatabase = stubDatabase;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { shortCircuit: true, url: "stub:cloudflare-workers" };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "stub:cloudflare-workers") {
      return {
        shortCircuit: true,
        format: "module",
        source: "export const env = globalThis.__verifyGuestStepEnv;",
      };
    }
    if (url.endsWith("/db/index.ts")) {
      return {
        shortCircuit: true,
        format: "module",
        source: "export const study = globalThis.__verifyGuestStepStudy; export function database() { return globalThis.__verifyGuestStepDatabase; }",
      };
    }
    if (url.endsWith("/app/account.ts")) {
      return {
        shortCircuit: true,
        format: "module",
        source: "export async function getAccount() { return null; } export const getApiAccount = getAccount;",
      };
    }
    return nextLoad(url, context);
  },
});

const {
  claimGuestStep,
  completeGuestStep,
  deleteGuestStepResults,
  releaseGuestStep,
} = await import("../lib/finals/guest-step-store");
const { admitGuestStepClaim, admitRateScopes, positiveLimit } = await import("../lib/finals/ai-admission");
const { isFinalsError } = await import("../lib/finals/db");

function rowCount(buildId: string) {
  const row = sqlite
    .prepare("SELECT COUNT(*) AS count FROM finals_guest_steps WHERE build_id = ?")
    .get(buildId) as { count: number };
  return row.count;
}

function totalRowCount() {
  const row = sqlite
    .prepare("SELECT COUNT(*) AS count FROM finals_guest_steps")
    .get() as { count: number };
  return row.count;
}

function sessionRowCount(sessionHash: string) {
  const row = sqlite
    .prepare("SELECT COUNT(*) AS count FROM finals_guest_steps WHERE session_hash = ?")
    .get(sessionHash) as { count: number };
  return row.count;
}

const realDateNow = Date.now;
let clock = 1_700_000_000_000;
Date.now = () => {
  clock += 100;
  return clock;
};

try {
  // 1. 50-step guest build: verify <= 2 retained rows, <= 48 batched R2 delete calls, each key deleted once.
  const sessionId = "guest-session-1";
  const buildId = "build-50-steps";
  const stepKeys: string[] = [];

  for (let step = 1; step <= 50; step += 1) {
    const stepId = `step-${String(step).padStart(2, "0")}`;
    const continuation = `continuation-${step}`;
    const claimed = await claimGuestStep({
      sessionId,
      buildId,
      stepId,
      operation: "advance",
      continuation,
    });
    assert.equal(claimed.kind, "claimed", `step ${step} should be claimed`);
    stepKeys.push(claimed.resultKey);

    const committed = await completeGuestStep({
      sessionId,
      buildId,
      stepId,
      leaseToken: claimed.leaseToken,
      resultKey: claimed.resultKey,
      body: JSON.stringify({ step }),
    });
    assert.equal(committed, true, `step ${step} should commit`);
    assert.ok(rowCount(buildId) <= 2, `step ${step} retained ${rowCount(buildId)} rows (expected <= 2)`);

    if (step <= 2) {
      assert.equal(deleteCalls.length, 0, `step ${step} should trigger zero R2 deletes`);
    }
  }

  assert.equal(rowCount(buildId), 2, "50-step build retains exactly 2 rows");
  assert.equal(deleteCalls.length, 48, "50-step build issues 48 batched R2 delete calls (down from 2,304)");
  const deletedKeys = deleteCalls.flat();
  assert.equal(deletedKeys.length, 48, "48 pruned R2 keys deleted in total");
  assert.equal(new Set(deletedKeys).size, 48, "each pruned R2 key is deleted exactly once");
  assert.deepEqual(
    new Set(deletedKeys),
    new Set(stepKeys.slice(0, 48)),
    "pruned keys match the first 48 steps",
  );
  assert.deepEqual(
    new Set(r2Objects.keys()),
    new Set(stepKeys.slice(48)),
    "only the last 2 step objects remain in R2",
  );

  // Confirm the 2 retained steps are still served from cache.
  for (const step of [49, 50]) {
    const cached = await claimGuestStep({
      sessionId,
      buildId,
      stepId: `step-${String(step).padStart(2, "0")}`,
      operation: "advance",
      continuation: `continuation-${step}`,
    });
    assert.equal(cached.kind, "cached", `step ${step} should remain cached`);
    assert.equal(cached.body, JSON.stringify({ step }));
  }

  // 2. Transient R2 delete error does not break an active guest step.
  failNextDelete = true;
  const step51 = await claimGuestStep({
    sessionId,
    buildId,
    stepId: "step-51",
    operation: "advance",
    continuation: "continuation-51",
  });
  assert.equal(step51.kind, "claimed");
  const step51Committed = await completeGuestStep({
    sessionId,
    buildId,
    stepId: "step-51",
    leaseToken: step51.leaseToken,
    resultKey: step51.resultKey,
    body: JSON.stringify({ step: 51 }),
  });
  assert.equal(step51Committed, true, "transient R2 delete failure does not fail completeGuestStep");
  assert.equal(rowCount(buildId), 2, "DB rows are still pruned even if R2 delete rejects");

  // 3. Backlog > 1,000 keys is chunked into <= 1,000-key R2 delete batches.
  deleteCalls.length = 0;
  const backlogBuildId = "build-backlog-1050";
  const seedClaim = await claimGuestStep({
    sessionId,
    buildId: backlogBuildId,
    stepId: "seed-keep-1",
    operation: "advance",
    continuation: "backlog-keep-1",
  });
  assert.equal(seedClaim.kind, "claimed");
  await completeGuestStep({
    sessionId,
    buildId: backlogBuildId,
    stepId: "seed-keep-1",
    leaseToken: seedClaim.leaseToken,
    resultKey: seedClaim.resultKey,
    body: JSON.stringify({ seed: 1 }),
  });

  const existingRow = sqlite
    .prepare("SELECT session_hash FROM finals_guest_steps WHERE build_id = ? LIMIT 1")
    .get(backlogBuildId) as { session_hash: string };
  const insertStmt = sqlite.prepare(`
    INSERT INTO finals_guest_steps
      (session_hash, build_id, step_id, operation, continuation_hash, lease_token, lease_until, result_key, result_bytes, expires_at, updated_at)
    VALUES (?, ?, ?, 'advance', ?, NULL, 0, ?, 12, ?, ?)
  `);
  sqlite.exec("BEGIN");
  for (let i = 1; i <= 1050; i += 1) {
    const key = `guest-ai-steps/${existingRow.session_hash}/${backlogBuildId}/old-${i}.json`;
    r2Objects.set(key, "{}");
    insertStmt.run(
      existingRow.session_hash,
      backlogBuildId,
      `old-${String(i).padStart(4, "0")}`,
      `cont-old-${i}`,
      key,
      clock + 86_400_000,
      clock - 10_000 - i,
    );
  }
  // Add one expired row too to verify expired + overflow are combined and deduplicated.
  const expiredKey = `guest-ai-steps/${existingRow.session_hash}/${backlogBuildId}/expired.json`;
  r2Objects.set(expiredKey, "{}");
  insertStmt.run(
    existingRow.session_hash,
    backlogBuildId,
    "expired-step",
    "cont-expired",
    expiredKey,
    clock - 1,
    clock - 50_000,
  );
  sqlite.exec("COMMIT");

  // Trigger prune via claiming a fresh step (also keeps seed-keep-1 + one other row).
  const triggerClaim = await claimGuestStep({
    sessionId,
    buildId: backlogBuildId,
    stepId: "seed-keep-2",
    operation: "advance",
    continuation: "backlog-keep-2",
  });
  assert.equal(triggerClaim.kind, "claimed");
  assert.equal(rowCount(backlogBuildId), 3, "after prune + new insert, 2 retained + 1 claimed row exist");
  assert.deepEqual(
    deleteCalls.map((chunk) => chunk.length),
    [1_000, 50],
    "1,050 pruned keys (1 expired + 1,049 overflow) are chunked into batches of 1,000 and 50",
  );
  assert.equal(r2Objects.has(expiredKey), false, "expired R2 object was deleted");

  await completeGuestStep({
    sessionId,
    buildId: backlogBuildId,
    stepId: "seed-keep-2",
    leaseToken: triggerClaim.leaseToken,
    resultKey: triggerClaim.resultKey,
    body: JSON.stringify({ seed: 2 }),
  });
  assert.equal(rowCount(backlogBuildId), 2, "backlog build retains 2 rows after completion");

  // 4. deleteGuestStepResults batches remaining keys into a single R2 delete call.
  deleteCalls.length = 0;
  await deleteGuestStepResults(sessionId, backlogBuildId);
  assert.equal(rowCount(backlogBuildId), 0, "deleteGuestStepResults removes all rows for build");
  assert.equal(deleteCalls.length, 1, "deleteGuestStepResults issues a single batched R2 delete call");
  assert.equal(deleteCalls[0].length, 2, "deleteGuestStepResults deletes both remaining keys in one batch");

  // 5. releaseGuestStep deletes uncommitted rows and leaves committed rows intact.
  const releaseSession = "guest-session-release";
  const releaseBuild = "build-release";
  const failedClaim = await claimGuestStep({
    sessionId: releaseSession,
    buildId: releaseBuild,
    stepId: "failed-step",
    operation: "advance",
    continuation: "cont-failed",
  });
  assert.equal(failedClaim.kind, "claimed");
  assert.equal(rowCount(releaseBuild), 1, "uncommitted claim inserts 1 row");
  await releaseGuestStep({
    sessionId: releaseSession,
    buildId: releaseBuild,
    stepId: "failed-step",
    leaseToken: failedClaim.leaseToken,
  });
  assert.equal(rowCount(releaseBuild), 0, "releaseGuestStep deletes uncommitted row instead of leaving a 24h tombstone");

  const committedClaim = await claimGuestStep({
    sessionId: releaseSession,
    buildId: releaseBuild,
    stepId: "committed-step",
    operation: "advance",
    continuation: "cont-committed",
  });
  assert.equal(committedClaim.kind, "claimed");
  assert.equal(
    await completeGuestStep({
      sessionId: releaseSession,
      buildId: releaseBuild,
      stepId: "committed-step",
      leaseToken: committedClaim.leaseToken,
      resultKey: committedClaim.resultKey,
      body: JSON.stringify({ ok: true }),
    }),
    true,
  );
  await releaseGuestStep({
    sessionId: releaseSession,
    buildId: releaseBuild,
    stepId: "committed-step",
    leaseToken: committedClaim.leaseToken,
  });
  assert.equal(rowCount(releaseBuild), 1, "releaseGuestStep keeps committed rows intact");
  await deleteGuestStepResults(releaseSession, releaseBuild);

  // 6. Per-session eviction across distinct build_id values deletes oldest rows and R2 keys
  //    (and still deletes DB rows even if R2 delete fails).
  sqlite.exec("DELETE FROM finals_guest_steps");
  r2Objects.clear();
  deleteCalls.length = 0;
  stubEnv.FINALS_GUEST_STEPS_MAX_PER_SESSION = "4";
  const multiBuildSession = "guest-session-multi-build";
  const multiKeys: string[] = [];
  for (let b = 1; b <= 10; b += 1) {
    if (b === 8) failNextDelete = true;
    const bId = `distinct-build-${String(b).padStart(2, "0")}`;
    const c = await claimGuestStep({
      sessionId: multiBuildSession,
      buildId: bId,
      stepId: `step-${b}`,
      operation: "advance",
      continuation: `cont-distinct-${b}`,
    });
    assert.equal(c.kind, "claimed");
    multiKeys.push(c.resultKey);
    assert.equal(
      await completeGuestStep({
        sessionId: multiBuildSession,
        buildId: bId,
        stepId: `step-${b}`,
        leaseToken: c.leaseToken,
        resultKey: c.resultKey,
        body: JSON.stringify({ build: b }),
      }),
      true,
    );
  }
  const multiHash = (sqlite
    .prepare("SELECT session_hash FROM finals_guest_steps LIMIT 1")
    .get() as { session_hash: string }).session_hash;
  assert.equal(
    sessionRowCount(multiHash),
    4,
    "per-session cap evicts oldest rows across distinct build_ids down to cap",
  );
  assert.equal(
    r2Objects.has(multiKeys[0]),
    false,
    "oldest build R2 object was evicted by per-session cap",
  );
  for (const key of multiKeys.slice(6)) {
    assert.equal(r2Objects.has(key), true, "newest 4 build R2 objects remain");
  }

  // 7. Global active row cap rejects new rows with 429 while allowing retries of existing
  //    cached/running steps and reclaiming expired rows first.
  sqlite.exec("DELETE FROM finals_guest_steps");
  r2Objects.clear();
  stubEnv.FINALS_GUEST_STEPS_MAX_PER_SESSION = "6";
  stubEnv.FINALS_GUEST_STEPS_MAX_GLOBAL_ROWS = "2";
  stubEnv.FINALS_GUEST_STEPS_MAX_GLOBAL_BYTES = "1000000";

  const capClaim1 = await claimGuestStep({
    sessionId: "global-sess-1",
    buildId: "global-build-1",
    stepId: "step-1",
    operation: "advance",
    continuation: "global-cont-1",
  });
  assert.equal(capClaim1.kind, "claimed");
  assert.equal(
    await completeGuestStep({
      sessionId: "global-sess-1",
      buildId: "global-build-1",
      stepId: "step-1",
      leaseToken: capClaim1.leaseToken,
      resultKey: capClaim1.resultKey,
      body: JSON.stringify({ n: 1 }),
    }),
    true,
  );

  const capClaim2 = await claimGuestStep({
    sessionId: "global-sess-2",
    buildId: "global-build-2",
    stepId: "step-2",
    operation: "advance",
    continuation: "global-cont-2",
    clientTabId: "tab-a",
  });
  assert.equal(capClaim2.kind, "claimed");

  // Retry of existing cached step still returns cached at global row cap.
  const cachedRetry = await claimGuestStep({
    sessionId: "global-sess-1",
    buildId: "global-build-1",
    stepId: "step-1",
    operation: "advance",
    continuation: "global-cont-1",
  });
  assert.equal(cachedRetry.kind, "cached");

  // Retry of active running step still returns running (HTTP 202 path) at global row cap.
  const runningRetry = await claimGuestStep({
    sessionId: "global-sess-2",
    buildId: "global-build-2",
    stepId: "step-2",
    operation: "advance",
    continuation: "global-cont-2",
    clientTabId: "tab-b",
  });
  assert.equal(runningRetry.kind, "running");

  // New step from a third session is rejected with 429 FinalsError.
  await assert.rejects(
    () =>
      claimGuestStep({
        sessionId: "global-sess-3",
        buildId: "global-build-3",
        stepId: "step-3",
        operation: "advance",
        continuation: "global-cont-3",
      }),
    (error: unknown) => isFinalsError(error) && error.status === 429,
    "claimGuestStep throws 429 FinalsError when global row cap is reached",
  );

  // If one of the active rows expires, cleanup frees a slot and the new claim succeeds.
  sqlite
    .prepare("UPDATE finals_guest_steps SET expires_at = ? WHERE build_id = ?")
    .run(clock - 1, "global-build-1");
  const capClaim3 = await claimGuestStep({
    sessionId: "global-sess-3",
    buildId: "global-build-3",
    stepId: "step-3",
    operation: "advance",
    continuation: "global-cont-3",
  });
  assert.equal(capClaim3.kind, "claimed", "expired row is cleaned up before enforcing global row cap");
  assert.equal(r2Objects.has(capClaim1.resultKey), false, "expired row R2 object is deleted during global cap cleanup");

  // 8. Global result_bytes cap rejects oversized commits and claims with 429 and cleans up R2.
  sqlite.exec("DELETE FROM finals_guest_steps");
  r2Objects.clear();
  stubEnv.FINALS_GUEST_STEPS_MAX_GLOBAL_ROWS = "100";
  stubEnv.FINALS_GUEST_STEPS_MAX_GLOBAL_BYTES = "100";

  const bytesClaim1 = await claimGuestStep({
    sessionId: "bytes-sess-1",
    buildId: "bytes-build-1",
    stepId: "step-1",
    operation: "advance",
    continuation: "bytes-cont-1",
  });
  assert.equal(bytesClaim1.kind, "claimed");
  assert.equal(
    await completeGuestStep({
      sessionId: "bytes-sess-1",
      buildId: "bytes-build-1",
      stepId: "step-1",
      leaseToken: bytesClaim1.leaseToken,
      resultKey: bytesClaim1.resultKey,
      body: "a".repeat(60),
    }),
    true,
  );

  const bytesClaim2 = await claimGuestStep({
    sessionId: "bytes-sess-2",
    buildId: "bytes-build-2",
    stepId: "step-2",
    operation: "advance",
    continuation: "bytes-cont-2",
  });
  assert.equal(bytesClaim2.kind, "claimed");

  // Committing 50 more bytes (60 + 50 = 110 > 100) throws 429 and deletes the R2 object.
  await assert.rejects(
    () =>
      completeGuestStep({
        sessionId: "bytes-sess-2",
        buildId: "bytes-build-2",
        stepId: "step-2",
        leaseToken: bytesClaim2.leaseToken,
        resultKey: bytesClaim2.resultKey,
        body: "b".repeat(50),
      }),
    (error: unknown) => isFinalsError(error) && error.status === 429,
    "completeGuestStep throws 429 FinalsError when global result_bytes cap would be exceeded",
  );
  assert.equal(r2Objects.has(bytesClaim2.resultKey), false, "rejected commit deletes its R2 object");

  // Committing 40 bytes (60 + 40 = 100 <= 100) succeeds.
  assert.equal(
    await completeGuestStep({
      sessionId: "bytes-sess-2",
      buildId: "bytes-build-2",
      stepId: "step-2",
      leaseToken: bytesClaim2.leaseToken,
      resultKey: bytesClaim2.resultKey,
      body: "b".repeat(40),
    }),
    true,
  );

  // Now at 100/100 bytes, claiming a new step fails with 429.
  await assert.rejects(
    () =>
      claimGuestStep({
        sessionId: "bytes-sess-3",
        buildId: "bytes-build-3",
        stepId: "step-3",
        operation: "advance",
        continuation: "bytes-cont-3",
      }),
    (error: unknown) => isFinalsError(error) && error.status === 429,
    "claimGuestStep throws 429 FinalsError when global result_bytes cap is full",
  );
  assert.equal(totalRowCount(), 2, "rejected claim inserts zero rows");

  // 9. Active/unexpired leases are never evicted by per-build or per-session pruning.
  sqlite.exec("DELETE FROM finals_guest_steps");
  r2Objects.clear();
  deleteCalls.length = 0;
  stubEnv.FINALS_GUEST_STEPS_MAX_PER_SESSION = "6";
  stubEnv.FINALS_GUEST_STEPS_MAX_GLOBAL_ROWS = "100";
  stubEnv.FINALS_GUEST_STEPS_MAX_GLOBAL_BYTES = "1000000";
  const activeBuildSession = "guest-session-active-build-lease";
  const activeBuildId = "active-build";
  const activeBuildClaim = await claimGuestStep({
    sessionId: activeBuildSession,
    buildId: activeBuildId,
    stepId: "step-active",
    operation: "advance",
    continuation: "cont-active-build",
    clientTabId: "tab-active",
  });
  assert.equal(activeBuildClaim.kind, "claimed");
  sqlite
    .prepare("UPDATE finals_guest_steps SET updated_at = ? WHERE build_id = ? AND step_id = ?")
    .run(clock - 50_000, activeBuildId, "step-active");
  for (const n of [2, 3]) {
    const c = await claimGuestStep({
      sessionId: activeBuildSession,
      buildId: activeBuildId,
      stepId: `step-${n}`,
      operation: "advance",
      continuation: `cont-active-build-${n}`,
    });
    assert.equal(c.kind, "claimed");
    assert.equal(
      await completeGuestStep({
        sessionId: activeBuildSession,
        buildId: activeBuildId,
        stepId: `step-${n}`,
        leaseToken: c.leaseToken,
        resultKey: c.resultKey,
        body: JSON.stringify({ n }),
      }),
      true,
    );
  }
  assert.equal(rowCount(activeBuildId), 3, "per-build prune preserves active lease row beyond cap");
  const activeBuildRetry = await claimGuestStep({
    sessionId: activeBuildSession,
    buildId: activeBuildId,
    stepId: "step-active",
    operation: "advance",
    continuation: "cont-active-build",
    clientTabId: "tab-active-2",
  });
  assert.equal(activeBuildRetry.kind, "running", "long-running per-build lease row still reports running");

  sqlite.exec("DELETE FROM finals_guest_steps");
  r2Objects.clear();
  deleteCalls.length = 0;
  stubEnv.FINALS_GUEST_STEPS_MAX_PER_SESSION = "2";
  const activeSessionSession = "guest-session-active-session-lease";
  const activeSessionBuild = "active-session-build";
  const activeSessionClaim = await claimGuestStep({
    sessionId: activeSessionSession,
    buildId: activeSessionBuild,
    stepId: "step-active",
    operation: "advance",
    continuation: "cont-active-session",
    clientTabId: "tab-active",
  });
  assert.equal(activeSessionClaim.kind, "claimed");
  sqlite
    .prepare("UPDATE finals_guest_steps SET updated_at = ? WHERE build_id = ?")
    .run(clock - 50_000, activeSessionBuild);
  for (const n of [2, 3]) {
    const build = `active-session-other-${n}`;
    const c = await claimGuestStep({
      sessionId: activeSessionSession,
      buildId: build,
      stepId: `step-${n}`,
      operation: "advance",
      continuation: `cont-active-session-${n}`,
    });
    assert.equal(c.kind, "claimed");
    assert.equal(
      await completeGuestStep({
        sessionId: activeSessionSession,
        buildId: build,
        stepId: `step-${n}`,
        leaseToken: c.leaseToken,
        resultKey: c.resultKey,
        body: JSON.stringify({ n }),
      }),
      true,
    );
  }
  const activeSessionRow = sqlite
    .prepare("SELECT lease_token FROM finals_guest_steps WHERE build_id = ?")
    .get(activeSessionBuild) as { lease_token: string | null } | undefined;
  assert.ok(activeSessionRow?.lease_token, "per-session prune preserves active lease row beyond cap");
  const activeSessionRetry = await claimGuestStep({
    sessionId: activeSessionSession,
    buildId: activeSessionBuild,
    stepId: "step-active",
    operation: "advance",
    continuation: "cont-active-session",
    clientTabId: "tab-active-2",
  });
  assert.equal(activeSessionRetry.kind, "running", "long-running per-session lease row still reports running");

  // 10. Requested cached step is not evicted by pruning before cached lookup.
  sqlite.exec("DELETE FROM finals_guest_steps");
  r2Objects.clear();
  deleteCalls.length = 0;
  stubEnv.FINALS_GUEST_STEPS_MAX_PER_SESSION = "6";
  stubEnv.FINALS_GUEST_STEPS_MAX_GLOBAL_ROWS = "100";
  stubEnv.FINALS_GUEST_STEPS_MAX_GLOBAL_BYTES = "1000000";
  const cachedSession = "guest-session-cached-preserve";
  const cachedKeys: string[] = [];
  for (let i = 1; i <= 3; i += 1) {
    const build = `preserve-build-${i}`;
    const step = `preserve-step-${i}`;
    const c = await claimGuestStep({
      sessionId: cachedSession,
      buildId: build,
      stepId: step,
      operation: "advance",
      continuation: `preserve-cont-${i}`,
    });
    assert.equal(c.kind, "claimed");
    cachedKeys.push(c.resultKey);
    assert.equal(
      await completeGuestStep({
        sessionId: cachedSession,
        buildId: build,
        stepId: step,
        leaseToken: c.leaseToken,
        resultKey: c.resultKey,
        body: JSON.stringify({ preserve: i }),
      }),
      true,
    );
  }
  stubEnv.FINALS_GUEST_STEPS_MAX_PER_SESSION = "2";
  const preservedCached = await claimGuestStep({
    sessionId: cachedSession,
    buildId: "preserve-build-1",
    stepId: "preserve-step-1",
    operation: "advance",
    continuation: "preserve-cont-1",
  });
  assert.equal(preservedCached.kind, "cached", "requested oldest cached step is preserved and served");
  assert.equal(preservedCached.body, JSON.stringify({ preserve: 1 }));
  assert.equal(r2Objects.has(cachedKeys[0]), true, "requested cached R2 object is not pruned before lookup");
  const preservedRow = sqlite
    .prepare("SELECT result_key FROM finals_guest_steps WHERE build_id = ? AND step_id = ?")
    .get("preserve-build-1", "preserve-step-1") as { result_key: string | null } | undefined;
  assert.equal(preservedRow?.result_key, cachedKeys[0], "requested cached DB row is not pruned before lookup");

  // 11. Per-session cap is enforced during the claim window (including the in-flight row).
  sqlite.exec("DELETE FROM finals_guest_steps");
  r2Objects.clear();
  deleteCalls.length = 0;
  stubEnv.FINALS_GUEST_STEPS_MAX_PER_SESSION = "2";
  stubEnv.FINALS_GUEST_STEPS_MAX_GLOBAL_ROWS = "100";
  stubEnv.FINALS_GUEST_STEPS_MAX_GLOBAL_BYTES = "1000000";
  const capWindowSession = "guest-session-cap-window";
  const capWindowKeys: string[] = [];
  for (let i = 1; i <= 2; i += 1) {
    const build = `cap-window-build-${i}`;
    const step = `cap-window-step-${i}`;
    const c = await claimGuestStep({
      sessionId: capWindowSession,
      buildId: build,
      stepId: step,
      operation: "advance",
      continuation: `cap-window-cont-${i}`,
    });
    assert.equal(c.kind, "claimed");
    capWindowKeys.push(c.resultKey);
    assert.equal(
      await completeGuestStep({
        sessionId: capWindowSession,
        buildId: build,
        stepId: step,
        leaseToken: c.leaseToken,
        resultKey: c.resultKey,
        body: JSON.stringify({ cap: i }),
      }),
      true,
    );
  }
  const capWindowHash = (sqlite
    .prepare("SELECT session_hash FROM finals_guest_steps LIMIT 1")
    .get() as { session_hash: string }).session_hash;
  assert.equal(sessionRowCount(capWindowHash), 2);
  const capWindowThird = await claimGuestStep({
    sessionId: capWindowSession,
    buildId: "cap-window-build-3",
    stepId: "cap-window-step-3",
    operation: "advance",
    continuation: "cap-window-cont-3",
  });
  assert.equal(capWindowThird.kind, "claimed");
  assert.equal(
    sessionRowCount(capWindowHash),
    2,
    "per-session cap includes the newly claimed in-flight row",
  );
  assert.equal(
    sqlite.prepare("SELECT 1 FROM finals_guest_steps WHERE build_id = ?").get("cap-window-build-1"),
    undefined,
    "oldest cached row is evicted during claim window",
  );
  assert.equal(r2Objects.has(capWindowKeys[0]), false, "oldest cached R2 object is evicted during claim window");
  assert.equal(
    await completeGuestStep({
      sessionId: capWindowSession,
      buildId: "cap-window-build-3",
      stepId: "cap-window-step-3",
      leaseToken: capWindowThird.leaseToken,
      resultKey: capWindowThird.resultKey,
      body: JSON.stringify({ cap: 3 }),
    }),
    true,
  );
  assert.equal(sessionRowCount(capWindowHash), 2, "per-session cap remains enforced after completing claimed step");

  // 12. Key rotation: populated step rows hashed with the previous key stay cached, completable,
  //     releasable, deletable, and migrate to the primary key during the rotation grace window.
  sqlite.exec("DELETE FROM finals_guest_steps");
  r2Objects.clear();
  deleteCalls.length = 0;
  stubEnv.FINALS_GUEST_STEPS_MAX_PER_SESSION = "20";
  stubEnv.FINALS_GUEST_STEPS_MAX_GLOBAL_ROWS = "100";
  stubEnv.FINALS_GUEST_STEPS_MAX_GLOBAL_BYTES = "1000000";
  stubEnv.FINALS_GUEST_SIGNING_KEY = "rotation-signing-key-a";
  delete stubEnv.FINALS_GUEST_SIGNING_KEY_PREVIOUS;

  const rotationSession = "guest-session-rotation";
  const rotationBuild = "build-rotation";
  const rotationBuildStep2 = "build-rotation-step-2";
  const rotationBuildRunning = "build-rotation-running";
  const rotationBuildRelease = "build-rotation-release";
  const rotationBuildMismatch = "build-rotation-mismatch";
  const rotationBuildNew = "build-rotation-new";
  const rotationStep1 = await claimGuestStep({
    sessionId: rotationSession,
    buildId: rotationBuild,
    stepId: "step-1",
    operation: "advance",
    continuation: "rotation-cont-1",
  });
  assert.equal(rotationStep1.kind, "claimed");
  assert.equal(
    await completeGuestStep({
      sessionId: rotationSession,
      buildId: rotationBuild,
      stepId: "step-1",
      leaseToken: rotationStep1.leaseToken,
      resultKey: rotationStep1.resultKey,
      body: JSON.stringify({ rotation: 1 }),
    }),
    true,
  );
  const rotationStep2 = await claimGuestStep({
    sessionId: rotationSession,
    buildId: rotationBuildStep2,
    stepId: "step-2",
    operation: "advance",
    continuation: "rotation-cont-2",
  });
  assert.equal(rotationStep2.kind, "claimed");
  assert.equal(
    await completeGuestStep({
      sessionId: rotationSession,
      buildId: rotationBuildStep2,
      stepId: "step-2",
      leaseToken: rotationStep2.leaseToken,
      resultKey: rotationStep2.resultKey,
      body: JSON.stringify({ rotation: 2 }),
    }),
    true,
  );
  const rotationRunning = await claimGuestStep({
    sessionId: rotationSession,
    buildId: rotationBuildRunning,
    stepId: "step-running",
    operation: "advance",
    continuation: "rotation-cont-running",
    clientTabId: "rotation-tab",
  });
  assert.equal(rotationRunning.kind, "claimed");
  const rotationRelease = await claimGuestStep({
    sessionId: rotationSession,
    buildId: rotationBuildRelease,
    stepId: "step-release",
    operation: "advance",
    continuation: "rotation-cont-release",
  });
  assert.equal(rotationRelease.kind, "claimed");
  const rotationMismatch = await claimGuestStep({
    sessionId: rotationSession,
    buildId: rotationBuildMismatch,
    stepId: "step-mismatch",
    operation: "advance",
    continuation: "rotation-cont-mismatch",
  });
  assert.equal(rotationMismatch.kind, "claimed");
  assert.equal(
    await completeGuestStep({
      sessionId: rotationSession,
      buildId: rotationBuildMismatch,
      stepId: "step-mismatch",
      leaseToken: rotationMismatch.leaseToken,
      resultKey: rotationMismatch.resultKey,
      body: JSON.stringify({ rotation: "mismatch" }),
    }),
    true,
  );
  const oldRotationHash = (sqlite
    .prepare("SELECT session_hash FROM finals_guest_steps WHERE build_id = ? LIMIT 1")
    .get(rotationBuild) as { session_hash: string }).session_hash;

  const deleteRotationSession = "guest-session-rotation-delete";
  const deleteRotationBuild = "build-rotation-delete";
  const deleteOldClaim = await claimGuestStep({
    sessionId: deleteRotationSession,
    buildId: deleteRotationBuild,
    stepId: "step-old",
    operation: "advance",
    continuation: "rotation-delete-old",
  });
  assert.equal(deleteOldClaim.kind, "claimed");
  assert.equal(
    await completeGuestStep({
      sessionId: deleteRotationSession,
      buildId: deleteRotationBuild,
      stepId: "step-old",
      leaseToken: deleteOldClaim.leaseToken,
      resultKey: deleteOldClaim.resultKey,
      body: JSON.stringify({ rotation: "delete-old" }),
    }),
    true,
  );

  stubEnv.FINALS_GUEST_SIGNING_KEY = "rotation-signing-key-b";
  stubEnv.FINALS_GUEST_SIGNING_KEY_PREVIOUS = "rotation-signing-key-a";

  const rotatedCachedStep1 = await claimGuestStep({
    sessionId: rotationSession,
    buildId: rotationBuild,
    stepId: "step-1",
    operation: "advance",
    continuation: "rotation-cont-1",
  });
  assert.equal(rotatedCachedStep1.kind, "cached");
  assert.equal(rotatedCachedStep1.body, JSON.stringify({ rotation: 1 }));
  const migratedStep1Hash = (sqlite
    .prepare("SELECT session_hash FROM finals_guest_steps WHERE build_id = ? AND step_id = ?")
    .get(rotationBuild, "step-1") as { session_hash: string }).session_hash;
  assert.notEqual(migratedStep1Hash, oldRotationHash, "cached step row migrates to primary session hash");
  assert.equal(sessionRowCount(oldRotationHash) > 0, true, "unaccessed rows remain under previous hash until accessed");

  const rotatedCachedStep2 = await claimGuestStep({
    sessionId: rotationSession,
    buildId: rotationBuildStep2,
    stepId: "step-2",
    operation: "advance",
    continuation: "rotation-cont-2",
  });
  assert.equal(rotatedCachedStep2.kind, "cached");
  assert.equal(rotatedCachedStep2.body, JSON.stringify({ rotation: 2 }));

  await releaseGuestStep({
    sessionId: rotationSession,
    buildId: rotationBuildRelease,
    stepId: "step-release",
    leaseToken: rotationRelease.leaseToken,
  });
  assert.equal(
    (sqlite.prepare("SELECT COUNT(*) AS count FROM finals_guest_steps WHERE build_id = ? AND step_id = ?")
      .get(rotationBuildRelease, "step-release") as { count: number }).count,
    0,
    "releaseGuestStep deletes a previous-key row during rotation",
  );

  const rotatedMismatch = await claimGuestStep({
    sessionId: rotationSession,
    buildId: rotationBuildMismatch,
    stepId: "step-mismatch",
    operation: "advance",
    continuation: "rotation-cont-mismatch-new",
  });
  assert.equal(rotatedMismatch.kind, "conflict", "different continuation still conflicts across hashes");
  assert.equal(
    (sqlite.prepare("SELECT COUNT(*) AS count FROM finals_guest_steps WHERE build_id = ? AND step_id = ?")
      .get(rotationBuildMismatch, "step-mismatch") as { count: number }).count,
    1,
    "conflicting retry does not create a duplicate primary-hash row",
  );

  assert.equal(
    await completeGuestStep({
      sessionId: rotationSession,
      buildId: rotationBuildRunning,
      stepId: "step-running",
      leaseToken: rotationRunning.leaseToken,
      resultKey: rotationRunning.resultKey,
      body: JSON.stringify({ rotation: "running" }),
    }),
    true,
    "completeGuestStep updates a lease claimed before rotation",
  );
  const rotatedRunningCached = await claimGuestStep({
    sessionId: rotationSession,
    buildId: rotationBuildRunning,
    stepId: "step-running",
    operation: "advance",
    continuation: "rotation-cont-running",
    clientTabId: "rotation-tab",
  });
  assert.equal(rotatedRunningCached.kind, "cached");
  assert.equal(rotatedRunningCached.body, JSON.stringify({ rotation: "running" }));

  const rotatedNewClaim = await claimGuestStep({
    sessionId: rotationSession,
    buildId: rotationBuildNew,
    stepId: "step-new",
    operation: "advance",
    continuation: "rotation-cont-new",
  });
  assert.equal(rotatedNewClaim.kind, "claimed");
  assert.equal(
    await completeGuestStep({
      sessionId: rotationSession,
      buildId: rotationBuildNew,
      stepId: "step-new",
      leaseToken: rotatedNewClaim.leaseToken,
      resultKey: rotatedNewClaim.resultKey,
      body: JSON.stringify({ rotation: "new" }),
    }),
    true,
  );

  // Delete mixed old-hash and new-hash rows/objects for one build during rotation.
  const deleteNewClaim = await claimGuestStep({
    sessionId: deleteRotationSession,
    buildId: deleteRotationBuild,
    stepId: "step-new",
    operation: "advance",
    continuation: "rotation-delete-new",
  });
  assert.equal(deleteNewClaim.kind, "claimed");
  assert.equal(
    await completeGuestStep({
      sessionId: deleteRotationSession,
      buildId: deleteRotationBuild,
      stepId: "step-new",
      leaseToken: deleteNewClaim.leaseToken,
      resultKey: deleteNewClaim.resultKey,
      body: JSON.stringify({ rotation: "delete-new" }),
    }),
    true,
  );
  assert.equal(rowCount(deleteRotationBuild), 2, "mixed-hash build has both previous-key and primary-key rows");
  await deleteGuestStepResults(deleteRotationSession, deleteRotationBuild);
  assert.equal(rowCount(deleteRotationBuild), 0, "deleteGuestStepResults removes rows under both hashes");
  assert.equal(r2Objects.has(deleteOldClaim.resultKey), false, "delete removes old-hash R2 object");
  assert.equal(r2Objects.has(deleteNewClaim.resultKey), false, "delete removes new-hash R2 object");

  // Rotation complete: previous key removed; migrated steps stay cached under the primary key.
  delete stubEnv.FINALS_GUEST_SIGNING_KEY_PREVIOUS;
  const postRotationStep1 = await claimGuestStep({
    sessionId: rotationSession,
    buildId: rotationBuild,
    stepId: "step-1",
    operation: "advance",
    continuation: "rotation-cont-1",
  });
  assert.equal(postRotationStep1.kind, "cached", "migrated step remains cached after previous key removal");
  assert.equal(postRotationStep1.body, JSON.stringify({ rotation: 1 }));
  for (const build of [
    rotationBuild,
    rotationBuildStep2,
    rotationBuildRunning,
    rotationBuildNew,
  ]) {
    await deleteGuestStepResults(rotationSession, build);
    assert.equal(rowCount(build), 0, `deleteGuestStepResults removes migrated build ${build}`);
  }
  for (const key of [
    rotationStep1.resultKey,
    rotationStep2.resultKey,
    rotationRunning.resultKey,
    rotatedNewClaim.resultKey,
  ]) {
    assert.equal(r2Objects.has(key), false, `rotated build R2 key ${key} was deleted`);
  }
  stubEnv.FINALS_GUEST_SIGNING_KEY = "test-guest-signing-key";

  // 13. Scoped advisory lock key and bounded expired-row pruning (LIMIT 200).
  assert.ok(observedLockKeys.length > 0, "expected locked guest-step batches");
  for (const locks of observedLockKeys) {
    assert.deepEqual(locks, ["quota:guest-steps"], "guest step batches must lock quota:guest-steps");
  }
  sqlite.exec("DELETE FROM finals_guest_steps");
  r2Objects.clear();
  deleteCalls.length = 0;
  stubEnv.FINALS_GUEST_STEPS_MAX_PER_SESSION = "6";
  stubEnv.FINALS_GUEST_STEPS_MAX_GLOBAL_ROWS = "1000";
  stubEnv.FINALS_GUEST_STEPS_MAX_GLOBAL_BYTES = "10000000";
  const boundedInsert = sqlite.prepare(`
    INSERT INTO finals_guest_steps
      (session_hash, build_id, step_id, operation, continuation_hash, lease_token, lease_until, result_key, result_bytes, expires_at, updated_at)
    VALUES (?, ?, ?, 'advance', ?, NULL, 0, ?, 10, ?, ?)
  `);
  sqlite.exec("BEGIN");
  for (let i = 1; i <= 250; i += 1) {
    const key = `guest-ai-steps/expired-sess/expired-build/step-${i}.json`;
    r2Objects.set(key, "{}");
    boundedInsert.run(
      `expired-sess-${i}`,
      "expired-build",
      `step-${i}`,
      `expired-cont-${i}`,
      key,
      clock - 10_000 + i,
      clock - 20_000 + i,
    );
  }
  sqlite.exec("COMMIT");
  const boundedClaim = await claimGuestStep({
    sessionId: "bounded-live-session",
    buildId: "bounded-live-build",
    stepId: "step-1",
    operation: "advance",
    continuation: "bounded-live-cont-1",
  });
  assert.equal(boundedClaim.kind, "claimed");
  const expiredAfterClaim = (
    sqlite
      .prepare("SELECT COUNT(*) AS count FROM finals_guest_steps WHERE expires_at <= ?")
      .get(clock) as { count: number }
  ).count;
  assert.equal(
    expiredAfterClaim,
    50,
    "claimGuestStep expired-row pruning must be bounded to 200 rows per batch",
  );
  // Seed 210 more expired rows (total 260 expired) and verify completeGuestStep also bounds pruning to 200.
  sqlite.exec("BEGIN");
  for (let i = 251; i <= 460; i += 1) {
    const key = `guest-ai-steps/expired-sess/expired-build/step-${i}.json`;
    r2Objects.set(key, "{}");
    boundedInsert.run(
      `expired-sess-${i}`,
      "expired-build",
      `step-${i}`,
      `expired-cont-${i}`,
      key,
      clock - 10_000 + i,
      clock - 20_000 + i,
    );
  }
  sqlite.exec("COMMIT");
  assert.equal(
    await completeGuestStep({
      sessionId: "bounded-live-session",
      buildId: "bounded-live-build",
      stepId: "step-1",
      leaseToken: boundedClaim.leaseToken,
      resultKey: boundedClaim.resultKey,
      body: JSON.stringify({ ok: true }),
    }),
    true,
  );
  // completeGuestStep runs 1 bounded prune (200) inside the locked batch + 1 bounded prune (200) in post-commit prune() = 0 left from 260.
  // Verify the R2 delete calls were each <= 200 keys (bounded batches).
  assert.ok(
    deleteCalls.every((batch) => batch.length <= 200),
    "completeGuestStep expired-row deletes must stay bounded per statement",
  );

  // 14. Lock-free fast path benchmark: 50 contended polls against an active guest step
  //     execute 0 guestQuotaLock() batches and 0 COUNT(*)/SUM(result_bytes) scans.
  sqlite.exec("DELETE FROM finals_guest_steps");
  r2Objects.clear();
  deleteCalls.length = 0;
  stubEnv.FINALS_GUEST_STEPS_MAX_PER_SESSION = "6";
  stubEnv.FINALS_GUEST_STEPS_MAX_GLOBAL_ROWS = "100";
  stubEnv.FINALS_GUEST_STEPS_MAX_GLOBAL_BYTES = "1000000";

  quotaLockBatches = 0;
  quotaScanQueries = 0;
  const fastPathClaim = await claimGuestStep({
    sessionId: "fast-path-session",
    buildId: "fast-path-build",
    stepId: "fast-path-step",
    operation: "advance",
    continuation: "fast-path-cont",
    clientTabId: "tab-owner",
  });
  assert.equal(fastPathClaim.kind, "claimed");
  assert.equal(quotaLockBatches, 1, "initial step claim still executes under guestQuotaLock()");

  quotaLockBatches = 0;
  quotaScanQueries = 0;
  for (let i = 0; i < 50; i += 1) {
    const poll = await claimGuestStep({
      sessionId: "fast-path-session",
      buildId: "fast-path-build",
      stepId: "fast-path-step",
      operation: "advance",
      continuation: "fast-path-cont",
      clientTabId: i % 2 === 0 ? "tab-observer" : "tab-owner",
    });
    assert.equal(poll.kind, "running", `contended poll ${i + 1} returns running`);
    assert.equal(poll.leaseOwner, i % 2 === 0 ? "other" : "self");
    assert.ok(poll.retryAfterMs >= 250);
  }
  assert.equal(
    quotaLockBatches,
    0,
    "50 contended guest step polls execute 0 guestQuotaLock() batches (down from 50)",
  );
  assert.equal(
    quotaScanQueries,
    0,
    "50 contended guest step polls execute 0 COUNT(*)/SUM(result_bytes) scans",
  );
  console.log("Guest step fast-path benchmark: 50 contended polls -> 0 guestQuotaLock() batches, 0 quota scans.");

  // 15. Cached step lookup also executes 0 guestQuotaLock() batches and 0 quota scans,
  //     while expired-lease takeover still falls through to guestQuotaLock().
  assert.equal(
    await completeGuestStep({
      sessionId: "fast-path-session",
      buildId: "fast-path-build",
      stepId: "fast-path-step",
      leaseToken: fastPathClaim.leaseToken,
      resultKey: fastPathClaim.resultKey,
      body: JSON.stringify({ fast: true }),
    }),
    true,
  );
  quotaLockBatches = 0;
  quotaScanQueries = 0;
  const fastCached = await claimGuestStep({
    sessionId: "fast-path-session",
    buildId: "fast-path-build",
    stepId: "fast-path-step",
    operation: "advance",
    continuation: "fast-path-cont",
  });
  assert.equal(fastCached.kind, "cached");
  assert.equal(fastCached.body, JSON.stringify({ fast: true }));
  assert.equal(quotaLockBatches, 0, "cached guest step lookup executes 0 guestQuotaLock() batches");
  assert.equal(quotaScanQueries, 0, "cached guest step lookup executes 0 quota scans");

  // Expired lease takeover falls through to guestQuotaLock() and re-claims.
  const expiredLeaseClaim = await claimGuestStep({
    sessionId: "fast-path-session",
    buildId: "fast-path-build",
    stepId: "fast-path-expired-lease",
    operation: "advance",
    continuation: "fast-path-expired-cont",
    clientTabId: "tab-1",
  });
  assert.equal(expiredLeaseClaim.kind, "claimed");
  sqlite
    .prepare("UPDATE finals_guest_steps SET lease_until = ? WHERE build_id = ? AND step_id = ?")
    .run(clock - 1, "fast-path-build", "fast-path-expired-lease");
  quotaLockBatches = 0;
  const reclaimed = await claimGuestStep({
    sessionId: "fast-path-session",
    buildId: "fast-path-build",
    stepId: "fast-path-expired-lease",
    operation: "advance",
    continuation: "fast-path-expired-cont",
    clientTabId: "tab-2",
  });
  assert.equal(reclaimed.kind, "claimed", "expired lease is reclaimed via locked batch");
  assert.equal(quotaLockBatches, 1, "expired lease reclaim executes guestQuotaLock() batch");

  delete stubEnv.FINALS_GUEST_STEPS_MAX_PER_SESSION;
  delete stubEnv.FINALS_GUEST_STEPS_MAX_GLOBAL_ROWS;
  delete stubEnv.FINALS_GUEST_STEPS_MAX_GLOBAL_BYTES;

  // 13. admitGuestStepClaim enforces per-IP minute, daily, and missing-IP caps with 429 + Retry-After.
  sqlite.exec("DELETE FROM finals_ai_rate_counters");
  clock = Math.floor(clock / 86_400_000) * 86_400_000 + 86_400_000;
  stubEnv.FINALS_GUEST_STEPS_IP_PER_MINUTE = "3";
  stubEnv.FINALS_GUEST_STEPS_IP_PER_DAY = "5";

  const ipA = "203.0.113.10";
  const ipB = "198.51.100.20";
  for (let i = 0; i < 3; i += 1) {
    await admitGuestStepClaim({ clientIp: ipA });
  }
  const totalCountBeforeMinuteDeny = (sqlite
    .prepare("SELECT COALESCE(SUM(count), 0) AS total FROM finals_ai_rate_counters")
    .get() as { total: number }).total;
  assert.equal(totalCountBeforeMinuteDeny, 6, "3 admitted claims increment minute + day counters to 6 total");

  await assert.rejects(
    () => admitGuestStepClaim({ clientIp: ipA }),
    (error: unknown) => {
      if (!isFinalsError(error) || error.status !== 429) return false;
      const retryAfter = Number(error.headers?.["Retry-After"]);
      return Number.isFinite(retryAfter) && retryAfter >= 1 && retryAfter <= 60;
    },
    "admitGuestStepClaim rejects 4th claim in same minute with HTTP 429 and minute Retry-After",
  );
  const totalCountAfterMinuteDeny = (sqlite
    .prepare("SELECT COALESCE(SUM(count), 0) AS total FROM finals_ai_rate_counters")
    .get() as { total: number }).total;
  assert.equal(totalCountAfterMinuteDeny, 6, "minute denial leaves counters unchanged (atomic rollback)");

  // A different IP has an independent bucket.
  await admitGuestStepClaim({ clientIp: ipB });

  // Advance past the 1-minute window; ipA can use its remaining 2 daily claims (total 5), then hits daily cap.
  clock += 61_000;
  await admitGuestStepClaim({ clientIp: ipA });
  await admitGuestStepClaim({ clientIp: ipA });
  await assert.rejects(
    () => admitGuestStepClaim({ clientIp: ipA }),
    (error: unknown) => {
      if (!isFinalsError(error) || error.status !== 429) return false;
      const retryAfter = Number(error.headers?.["Retry-After"]);
      return Number.isFinite(retryAfter) && retryAfter > 60 && retryAfter <= 86_400;
    },
    "admitGuestStepClaim rejects 6th claim in 24h with HTTP 429 and daily Retry-After",
  );

  // Advance past the 24-hour window; new daily bucket opens and ipA is admitted again.
  clock += 24 * 60 * 60 * 1000 + 1_000;
  await admitGuestStepClaim({ clientIp: ipA });

  // Missing/blank IP uses stricter shared caps (10/min, 20/day) under default env limits.
  sqlite.exec("DELETE FROM finals_ai_rate_counters");
  delete stubEnv.FINALS_GUEST_STEPS_IP_PER_MINUTE;
  delete stubEnv.FINALS_GUEST_STEPS_IP_PER_DAY;
  clock = Math.floor(clock / 86_400_000) * 86_400_000 + 86_400_000;

  for (let i = 0; i < 10; i += 1) {
    await admitGuestStepClaim({ clientIp: i % 2 === 0 ? undefined : "   " });
  }
  await assert.rejects(
    () => admitGuestStepClaim({}),
    (error: unknown) => {
      if (!isFinalsError(error) || error.status !== 429) return false;
      const retryAfter = Number(error.headers?.["Retry-After"]);
      return Number.isFinite(retryAfter) && retryAfter >= 1 && retryAfter <= 60;
    },
    "missing-IP bucket enforces 10/min cap with HTTP 429 and Retry-After",
  );

  // Next minute: 10 more succeed (20 total in 24h), then 21st hits the 20/day missing-IP cap.
  clock += 61_000;
  for (let i = 0; i < 10; i += 1) {
    await admitGuestStepClaim({});
  }
  await assert.rejects(
    () => admitGuestStepClaim({}),
    (error: unknown) => {
      if (!isFinalsError(error) || error.status !== 429) return false;
      const retryAfter = Number(error.headers?.["Retry-After"]);
      return Number.isFinite(retryAfter) && retryAfter > 60 && retryAfter <= 86_400;
    },
    "missing-IP bucket enforces 20/day cap with HTTP 429 and daily Retry-After",
  );
  sqlite.exec("DELETE FROM finals_ai_rate_counters");

  // 14. positiveLimit edge cases and admitRateScopes error forwarding.
  assert.equal(positiveLimit(undefined, 15), 15, "undefined falls back");
  assert.equal(positiveLimit("", 15), 15, "empty string falls back");
  assert.equal(positiveLimit("0", 15), 15, "zero falls back");
  assert.equal(positiveLimit("0.5", 15), 15, "fractional value < 1 falls back instead of returning 0");
  assert.equal(positiveLimit("10.9", 15), 10, "fractional value >= 1 floors to integer");
  assert.equal(positiveLimit("10abc", 15), 15, "trailing non-numeric text falls back");
  assert.equal(positiveLimit("25", 15), 25, "valid positive integer string parses");
  assert.equal(positiveLimit("-3", 15), 15, "negative number falls back");
  assert.equal(positiveLimit("Infinity", 15), 15, "Infinity falls back");

  nextRpcError = { code: "40001", message: "Simulated admit_rate_scopes RPC failure" };
  const loggedErrors: unknown[][] = [];
  const origConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    if (args.length === 1 && typeof args[0] === "string" && args[0].startsWith("{")) {
      try {
        const parsed = JSON.parse(args[0]) as Record<string, unknown>;
        if (typeof parsed.event === "string") {
          loggedErrors.push([parsed.event, parsed]);
          return;
        }
      } catch {
        // Fall through to raw args.
      }
    }
    loggedErrors.push(args);
  };
  try {
    await assert.rejects(
      () =>
        admitRateScopes({
          scopes: [{ scope_key: "test:error", limit: 1 }],
          now: clock,
          windowStart: clock,
          expiresAt: clock + 60_000,
        }),
      (error: unknown) =>
        error instanceof Error && error.message === "Simulated admit_rate_scopes RPC failure",
      "admitRateScopes forwards RPC error message",
    );
  } finally {
    console.error = origConsoleError;
  }
  assert.equal(loggedErrors.length, 1, "admitRateScopes logs one structured error before throwing");
  assert.equal(loggedErrors[0][0], "admit_rate_scopes");
  const rpcErrorPayload = loggedErrors[0][1] as Record<string, unknown>;
  assert.equal(typeof rpcErrorPayload, "object");
  assert.ok(rpcErrorPayload && typeof rpcErrorPayload.callId === "string" && rpcErrorPayload.callId.length > 0);
  assert.deepEqual(rpcErrorPayload.scopes, ["test:error"]);
  assert.equal(rpcErrorPayload.code, "40001");
} finally {
  Date.now = realDateNow;
}

console.log("Guest step store pruning and batched R2 delete checks passed.");
