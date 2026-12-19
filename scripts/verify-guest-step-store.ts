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
`);

function toSqliteSql(sql: string) {
  return sql.replace(/\bOFFSET\s+(\d+)\b/gi, "LIMIT -1 OFFSET $1");
}

function executeStatement<T = Record<string, unknown>>(
  sql: string,
  values: unknown[],
): QueryResult<T> {
  const translated = toSqliteSql(sql);
  const stmt = sqlite.prepare(translated);
  const params = values.map((value) =>
    value === undefined ? null : value,
  ) as (string | number | bigint | Uint8Array | null)[];
  const returnsRows = /^\s*select\b|\breturning\b/i.test(translated);
  if (returnsRows) {
    const rows = stmt.all(...params) as T[];
    return { results: rows, meta: { changes: rows.length }, success: true };
  }
  const info = stmt.run(...params);
  return {
    results: [],
    meta: { changes: Number(info.changes) },
    success: true,
  };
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

const stubStudy = {
  prepare: (sql: string) => new StubStatement(sql),
  async batch<T = Record<string, unknown>>(
    items: StubStatement[],
  ): Promise<QueryResult<T>[]> {
    if (!items.length) return [];
    sqlite.exec("BEGIN");
    try {
      const out = items.map((item) =>
        executeStatement<T>(item.sql, item.values),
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
    assert.ok(
      batch.length > 0,
      "bucket.delete should not be called with an empty batch",
    );
    assert.ok(
      batch.length <= 1_000,
      `bucket.delete batch size ${batch.length} exceeds R2 1,000-key limit`,
    );
    deleteCalls.push(batch);
    if (failNextDelete) {
      failNextDelete = false;
      throw new Error("Simulated transient R2 error");
    }
    for (const key of batch) r2Objects.delete(key);
  },
};

const stubEnv = {
  FINALS_GUEST_SIGNING_KEY: "test-guest-signing-key",
  COURSE_PDFS: stubBucket,
};

const globalState = globalThis as unknown as {
  __verifyGuestStepEnv?: typeof stubEnv;
  __verifyGuestStepStudy?: typeof stubStudy;
};
globalState.__verifyGuestStepEnv = stubEnv;
globalState.__verifyGuestStepStudy = stubStudy;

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
        source:
          "export const study = globalThis.__verifyGuestStepStudy; export function database() { throw new Error('unused'); }",
      };
    }
    if (url.endsWith("/app/account.ts")) {
      return {
        shortCircuit: true,
        format: "module",
        source: "export async function getAccount() { return null; }",
      };
    }
    return nextLoad(url, context);
  },
});

const { claimGuestStep, completeGuestStep, deleteGuestStepResults } =
  await import("../lib/finals/guest-step-store");

function rowCount(buildId: string) {
  const row = sqlite
    .prepare(
      "SELECT COUNT(*) AS count FROM finals_guest_steps WHERE build_id = ?",
    )
    .get(buildId) as { count: number };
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
    assert.ok(
      rowCount(buildId) <= 2,
      `step ${step} retained ${rowCount(buildId)} rows (expected <= 2)`,
    );

    if (step <= 2) {
      assert.equal(
        deleteCalls.length,
        0,
        `step ${step} should trigger zero R2 deletes`,
      );
    }
  }

  assert.equal(rowCount(buildId), 2, "50-step build retains exactly 2 rows");
  assert.equal(
    deleteCalls.length,
    48,
    "50-step build issues 48 batched R2 delete calls (down from 2,304)",
  );
  const deletedKeys = deleteCalls.flat();
  assert.equal(deletedKeys.length, 48, "48 pruned R2 keys deleted in total");
  assert.equal(
    new Set(deletedKeys).size,
    48,
    "each pruned R2 key is deleted exactly once",
  );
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
  assert.equal(
    step51Committed,
    true,
    "transient R2 delete failure does not fail completeGuestStep",
  );
  assert.equal(
    rowCount(buildId),
    2,
    "DB rows are still pruned even if R2 delete rejects",
  );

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
    .prepare(
      "SELECT session_hash FROM finals_guest_steps WHERE build_id = ? LIMIT 1",
    )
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
  assert.equal(
    rowCount(backlogBuildId),
    3,
    "after prune + new insert, 2 retained + 1 claimed row exist",
  );
  assert.deepEqual(
    deleteCalls.map((chunk) => chunk.length),
    [1_000, 50],
    "1,050 pruned keys (1 expired + 1,049 overflow) are chunked into batches of 1,000 and 50",
  );
  assert.equal(
    r2Objects.has(expiredKey),
    false,
    "expired R2 object was deleted",
  );

  await completeGuestStep({
    sessionId,
    buildId: backlogBuildId,
    stepId: "seed-keep-2",
    leaseToken: triggerClaim.leaseToken,
    resultKey: triggerClaim.resultKey,
    body: JSON.stringify({ seed: 2 }),
  });
  assert.equal(
    rowCount(backlogBuildId),
    2,
    "backlog build retains 2 rows after completion",
  );

  // 4. deleteGuestStepResults batches remaining keys into a single R2 delete call.
  deleteCalls.length = 0;
  await deleteGuestStepResults(sessionId, backlogBuildId);
  assert.equal(
    rowCount(backlogBuildId),
    0,
    "deleteGuestStepResults removes all rows for build",
  );
  assert.equal(
    deleteCalls.length,
    1,
    "deleteGuestStepResults issues a single batched R2 delete call",
  );
  assert.equal(
    deleteCalls[0].length,
    2,
    "deleteGuestStepResults deletes both remaining keys in one batch",
  );
} finally {
  Date.now = realDateNow;
}

console.log("Guest step store pruning and batched R2 delete checks passed.");
