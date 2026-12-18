import assert from "node:assert/strict";
import { registerHooks } from "node:module";

interface GuestStepRow {
  session_hash: string;
  build_id: string;
  step_id: string;
  operation: string;
  continuation_hash: string;
  lease_token: string | null;
  lease_until: number;
  result_key: string | null;
  result_bytes: number | null;
  expires_at: number;
  updated_at: number;
}

class FakeDb {
  rows: GuestStepRow[] = [];

  prepare(sql: string) {
    const normalized = sql.replace(/\s+/g, " ").trim();
    return {
      bind: (...args: unknown[]) => ({
        all: async <T>() => this.execute<T>(normalized, args),
        run: async <T>() => this.execute<T>(normalized, args),
        first: async <T>() => {
          const result = await this.execute<T>(normalized, args);
          return result.results[0] ?? null;
        },
      }),
    };
  }

  private async execute<T>(sql: string, args: unknown[]): Promise<{ results: T[]; meta: { changes: number }; success: boolean }> {
    if (sql.startsWith("INSERT INTO finals_guest_steps")) {
      const [session_hash, build_id, step_id, operation, continuation_hash, expires_at, updated_at] = args as [
        string, string, string, string, string, number, number,
      ];
      const conflict = this.rows.some(
        (row) =>
          (row.session_hash === session_hash && row.build_id === build_id && row.step_id === step_id) ||
          (row.session_hash === session_hash && row.build_id === build_id && row.continuation_hash === continuation_hash),
      );
      if (conflict) return { results: [], meta: { changes: 0 }, success: true };
      this.rows.push({
        session_hash,
        build_id,
        step_id,
        operation,
        continuation_hash,
        lease_token: null,
        lease_until: 0,
        result_key: null,
        result_bytes: null,
        expires_at,
        updated_at,
      });
      return { results: [], meta: { changes: 1 }, success: true };
    }

    if (sql.startsWith("SELECT operation,continuation_hash,lease_token,lease_until,result_key FROM finals_guest_steps")) {
      const [session_hash, build_id, step_id] = args as [string, string, string];
      const matches = this.rows
        .filter((row) => row.session_hash === session_hash && row.build_id === build_id && row.step_id === step_id)
        .map(({ operation, continuation_hash, lease_token, lease_until, result_key }) => ({
          operation, continuation_hash, lease_token, lease_until, result_key,
        }));
      return { results: matches as T[], meta: { changes: 0 }, success: true };
    }

    if (sql.startsWith("SELECT step_id,result_key FROM finals_guest_steps WHERE session_hash=? AND build_id=? AND expires_at<=?")) {
      const [session_hash, build_id, now, leaseNow] = args as [string, string, number, number];
      const matches = this.rows
        .filter(
          (row) =>
            row.session_hash === session_hash &&
            row.build_id === build_id &&
            row.expires_at <= now &&
            (row.lease_token === null || row.lease_until <= leaseNow),
        )
        .map(({ step_id, result_key }) => ({ step_id, result_key }));
      return { results: matches as T[], meta: { changes: 0 }, success: true };
    }

    if (sql.includes("OFFSET 2")) {
      const [session_hash, build_id, now] = args as [string, string, number];
      const matches = this.rows
        .filter(
          (row) =>
            row.session_hash === session_hash &&
            row.build_id === build_id &&
            row.result_key !== null &&
            (row.lease_token === null || row.lease_until <= now),
        )
        .sort((a, b) => (b.updated_at - a.updated_at) || b.step_id.localeCompare(a.step_id))
        .slice(2)
        .map(({ step_id, result_key }) => ({ step_id, result_key }));
      return { results: matches as T[], meta: { changes: 0 }, success: true };
    }

    if (sql === "SELECT step_id,result_key FROM finals_guest_steps WHERE session_hash=? AND build_id=?") {
      const [session_hash, build_id] = args as [string, string];
      const matches = this.rows
        .filter((row) => row.session_hash === session_hash && row.build_id === build_id)
        .map(({ step_id, result_key }) => ({ step_id, result_key }));
      return { results: matches as T[], meta: { changes: 0 }, success: true };
    }

    if (sql.startsWith("UPDATE finals_guest_steps SET lease_token=?,lease_until=?,updated_at=?")) {
      const [lease_token, lease_until, updated_at, session_hash, build_id, step_id, now] = args as [
        string, number, number, string, string, string, number,
      ];
      let changes = 0;
      for (const row of this.rows) {
        if (
          row.session_hash === session_hash &&
          row.build_id === build_id &&
          row.step_id === step_id &&
          row.result_key === null &&
          (row.lease_token === null || row.lease_until <= now)
        ) {
          row.lease_token = lease_token;
          row.lease_until = lease_until;
          row.updated_at = updated_at;
          changes++;
        }
      }
      return { results: [], meta: { changes }, success: true };
    }

    if (sql.startsWith("UPDATE finals_guest_steps SET result_key=?,result_bytes=?,lease_token=NULL,lease_until=0,updated_at=?")) {
      const [result_key, result_bytes, updated_at, session_hash, build_id, step_id, lease_token] = args as [
        string, number, number, string, string, string, string,
      ];
      let changes = 0;
      for (const row of this.rows) {
        if (
          row.session_hash === session_hash &&
          row.build_id === build_id &&
          row.step_id === step_id &&
          row.lease_token === lease_token
        ) {
          row.result_key = result_key;
          row.result_bytes = result_bytes;
          row.lease_token = null;
          row.lease_until = 0;
          row.updated_at = updated_at;
          changes++;
        }
      }
      return { results: [], meta: { changes }, success: true };
    }

    if (sql.startsWith("UPDATE finals_guest_steps SET lease_token=NULL,lease_until=0,updated_at=?")) {
      const [updated_at, session_hash, build_id, step_id, lease_token] = args as [
        number, string, string, string, string,
      ];
      let changes = 0;
      for (const row of this.rows) {
        if (
          row.session_hash === session_hash &&
          row.build_id === build_id &&
          row.step_id === step_id &&
          row.lease_token === lease_token
        ) {
          row.lease_token = null;
          row.lease_until = 0;
          row.updated_at = updated_at;
          changes++;
        }
      }
      return { results: [], meta: { changes }, success: true };
    }

    if (sql.startsWith("DELETE FROM finals_guest_steps WHERE session_hash=? AND build_id=? AND step_id IN (")) {
      const hasLeaseGuard = sql.includes("AND (lease_token IS NULL OR lease_until<=?)");
      const session_hash = args[0] as string;
      const build_id = args[1] as string;
      const now = hasLeaseGuard ? (args[args.length - 1] as number) : undefined;
      const stepIds = new Set((hasLeaseGuard ? args.slice(2, -1) : args.slice(2)) as string[]);
      const before = this.rows.length;
      this.rows = this.rows.filter((row) => {
        if (row.session_hash !== session_hash || row.build_id !== build_id || !stepIds.has(row.step_id)) return true;
        if (now !== undefined && row.lease_token !== null && row.lease_until > now) return true;
        return false;
      });
      return { results: [], meta: { changes: before - this.rows.length }, success: true };
    }

    if (sql === "DELETE FROM finals_guest_steps WHERE session_hash=? AND build_id=?") {
      const [session_hash, build_id] = args as [string, string];
      const before = this.rows.length;
      this.rows = this.rows.filter((row) => !(row.session_hash === session_hash && row.build_id === build_id));
      return { results: [], meta: { changes: before - this.rows.length }, success: true };
    }

    throw new Error(`Unhandled SQL in FakeDb: ${sql}`);
  }
}

class FakeBucket {
  objects = new Map<string, string>();
  deleteCalls: string[][] = [];
  failNextDeletes = 0;

  async get(key: string) {
    const value = this.objects.get(key);
    return value === undefined ? null : { text: async () => value };
  }

  async put(key: string, value: string) {
    this.objects.set(key, value);
  }

  async delete(keys: string | string[]) {
    const list = Array.isArray(keys) ? [...keys] : [keys];
    assert.ok(Array.isArray(keys), "bucket().delete should be called with a key array for batch deletes");
    assert.ok(list.length > 0, "bucket().delete must not be called with an empty key array");
    assert.ok(list.length <= 1000, `bucket().delete chunk size ${list.length} exceeds 1000`);
    this.deleteCalls.push(list);
    if (this.failNextDeletes > 0) {
      this.failNextDeletes--;
      throw new Error("Transient R2 delete error");
    }
    for (const key of list) this.objects.delete(key);
  }
}

const fakeDb = new FakeDb();
const fakeBucket = new FakeBucket();

class MockFinalsError extends Error {
  readonly isFinalsError = true;
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

const mockDbGlobal = globalThis as typeof globalThis & {
  __guestStepStoreMocks?: {
    db: () => FakeDb;
    bucket: () => FakeBucket;
    config: { FINALS_GUEST_SIGNING_KEY: string };
    FinalsError: typeof MockFinalsError;
  };
};

mockDbGlobal.__guestStepStoreMocks = {
  db: () => fakeDb,
  bucket: () => fakeBucket,
  config: { FINALS_GUEST_SIGNING_KEY: "test-guest-step-signing-secret" },
  FinalsError: MockFinalsError,
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "./db" && context.parentURL?.endsWith("guest-step-store.ts")) {
      return { shortCircuit: true, url: "mock:finals-db" };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "mock:finals-db") {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          const m = globalThis.__guestStepStoreMocks;
          export const db = m.db;
          export const bucket = m.bucket;
          export const config = m.config;
          export const FinalsError = m.FinalsError;
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const { claimGuestStep, completeGuestStep, deleteGuestStepResults } = await import("../lib/finals/guest-step-store");

let fakeNow = 1_700_000_000_000;
const realDateNow = Date.now;
Date.now = () => fakeNow;

try {
  // 1. 60-step sequence: at most 58 unique R2 deletes, retains 2 most recent payloads, no 409 on stale rows.
  const sessionId = "guest-session-1";
  const buildId = "build-60-steps";
  for (let i = 1; i <= 60; i++) {
    fakeNow += 100;
    const stepId = `step-${String(i).padStart(3, "0")}`;
    const continuation = `cont-${i}`;
    const claim = await claimGuestStep({ sessionId, buildId, stepId, operation: "advance", continuation });
    assert.equal(claim.kind, "claimed", `step ${i} should be claimed`);
    fakeNow += 10;
    const committed = await completeGuestStep({
      sessionId,
      buildId,
      stepId,
      leaseToken: claim.leaseToken,
      resultKey: claim.resultKey,
      body: JSON.stringify({ step: i }),
    });
    assert.equal(committed, true, `step ${i} should commit`);
  }

  const allDeletedKeys = fakeBucket.deleteCalls.flat();
  const uniqueDeletedKeys = new Set(allDeletedKeys);
  assert.equal(allDeletedKeys.length, 58, `expected 58 total R2 deletes across 60 steps, got ${allDeletedKeys.length}`);
  assert.equal(uniqueDeletedKeys.size, 58, `expected 58 unique R2 deletes, got ${uniqueDeletedKeys.size}`);
  assert.equal(fakeBucket.objects.size, 2, "only the 2 most recent step payloads should remain in R2");
  assert.equal(fakeDb.rows.length, 2, "only the 2 most recent step rows should remain in DB");

  // Cached replay of the 2 most recent steps (59 and 60) succeeds.
  for (const recent of [59, 60]) {
    const stepId = `step-${String(recent).padStart(3, "0")}`;
    const replay = await claimGuestStep({
      sessionId,
      buildId,
      stepId,
      operation: "advance",
      continuation: `cont-${recent}`,
    });
    assert.equal(replay.kind, "cached", `recent step ${recent} should be served from cache`);
    assert.equal(replay.body, JSON.stringify({ step: recent }));
  }

  // Retrying a pruned stale step (step 1) must NOT return 409 conflict.
  const staleRetry = await claimGuestStep({
    sessionId,
    buildId,
    stepId: "step-001",
    operation: "advance",
    continuation: "cont-1",
  });
  assert.notEqual(staleRetry.kind, "conflict", "pruned stale step must not return conflict (409)");
  assert.equal(staleRetry.kind, "claimed", "pruned stale step should be cleanly re-claimable");

  // 2. Active lease preservation: active leased step is never pruned (even past OFFSET 2 or expires_at <= now).
  fakeDb.rows = [];
  fakeBucket.objects.clear();
  fakeBucket.deleteCalls = [];

  const leaseBuildId = "build-active-lease";
  const activeClaim = await claimGuestStep({
    sessionId,
    buildId: leaseBuildId,
    stepId: "step-active",
    operation: "advance",
    continuation: "cont-active",
  });
  assert.equal(activeClaim.kind, "claimed");
  // Force active row to have an expired expires_at while still holding an active lease.
  const activeRow = fakeDb.rows.find((row) => row.step_id === "step-active")!;
  activeRow.expires_at = fakeNow - 1;
  assert.ok(activeRow.lease_until > fakeNow, "active row lease must still be valid");

  for (let i = 1; i <= 4; i++) {
    fakeNow += 100;
    const stepId = `step-done-${i}`;
    const c = await claimGuestStep({
      sessionId,
      buildId: leaseBuildId,
      stepId,
      operation: "advance",
      continuation: `cont-done-${i}`,
    });
    assert.equal(c.kind, "claimed");
    fakeNow += 10;
    await completeGuestStep({
      sessionId,
      buildId: leaseBuildId,
      stepId,
      leaseToken: c.leaseToken,
      resultKey: c.resultKey,
      body: JSON.stringify({ done: i }),
    });
  }
  assert.ok(
    fakeDb.rows.some((row) => row.step_id === "step-active" && row.lease_token === activeClaim.leaseToken),
    "actively leased step must never be pruned",
  );
  assert.equal(
    fakeDb.rows.filter((row) => row.result_key !== null).length,
    2,
    "2 most recent completed steps should remain alongside the active lease",
  );

  // 3. Transient R2 delete failure leaves result_key intact and retries on next prune.
  fakeDb.rows = [];
  fakeBucket.objects.clear();
  fakeBucket.deleteCalls = [];

  const retryBuildId = "build-transient-r2";
  for (let i = 1; i <= 2; i++) {
    fakeNow += 100;
    const c = await claimGuestStep({
      sessionId,
      buildId: retryBuildId,
      stepId: `s-${i}`,
      operation: "advance",
      continuation: `c-${i}`,
    });
    assert.equal(c.kind, "claimed");
    fakeNow += 10;
    await completeGuestStep({
      sessionId,
      buildId: retryBuildId,
      stepId: `s-${i}`,
      leaseToken: c.leaseToken,
      resultKey: c.resultKey,
      body: JSON.stringify({ i }),
    });
  }

  fakeBucket.failNextDeletes = 1;
  fakeNow += 100;
  const c3 = await claimGuestStep({
    sessionId,
    buildId: retryBuildId,
    stepId: "s-3",
    operation: "advance",
    continuation: "c-3",
  });
  assert.equal(c3.kind, "claimed");
  fakeNow += 10;
  await completeGuestStep({
    sessionId,
    buildId: retryBuildId,
    stepId: "s-3",
    leaseToken: c3.leaseToken,
    resultKey: c3.resultKey,
    body: JSON.stringify({ i: 3 }),
  });

  // Because R2 delete failed transiently, s-1 must still be intact in DB and R2.
  const s1AfterFailure = fakeDb.rows.find((row) => row.step_id === "s-1");
  assert.ok(s1AfterFailure && s1AfterFailure.result_key, "failed R2 delete must leave result_key intact in DB");
  assert.ok(fakeBucket.objects.has(s1AfterFailure.result_key!), "failed R2 delete must leave object in R2");

  // Next claim triggers prune(), which now succeeds and cleans up s-1.
  fakeNow += 100;
  const c4 = await claimGuestStep({
    sessionId,
    buildId: retryBuildId,
    stepId: "s-4",
    operation: "advance",
    continuation: "c-4",
  });
  assert.equal(c4.kind, "claimed");
  assert.equal(
    fakeDb.rows.find((row) => row.step_id === "s-1"),
    undefined,
    "subsequent prune should retry and remove previously failed row",
  );
  assert.equal(fakeBucket.objects.has(s1AfterFailure.result_key!), false, "subsequent prune should delete R2 object");

  // 4. Batch chunking > 1,000 keys and build completion cleanup via deleteGuestStepResults.
  fakeDb.rows = [];
  fakeBucket.objects.clear();
  fakeBucket.deleteCalls = [];

  const batchBuildId = "build-batch-1250";
  // Claim once to get the session_hash used for this sessionId.
  const seed = await claimGuestStep({
    sessionId,
    buildId: batchBuildId,
    stepId: "seed-0",
    operation: "advance",
    continuation: "seed-0",
  });
  assert.equal(seed.kind, "claimed");
  const sessionHash = fakeDb.rows[0].session_hash;
  fakeDb.rows = [];

  for (let i = 0; i < 1250; i++) {
    const key = `guest-ai-steps/${sessionHash}/${batchBuildId}/step-${i}.json`;
    fakeBucket.objects.set(key, "{}");
    fakeDb.rows.push({
      session_hash: sessionHash,
      build_id: batchBuildId,
      step_id: `step-${i}`,
      operation: "advance",
      continuation_hash: `hash-${i}`,
      lease_token: null,
      lease_until: 0,
      result_key: key,
      result_bytes: 2,
      expires_at: fakeNow + 60_000,
      updated_at: fakeNow + i,
    });
  }

  await deleteGuestStepResults(sessionId, batchBuildId);
  assert.deepEqual(
    fakeBucket.deleteCalls.map((chunk) => chunk.length),
    [1000, 250],
    "deleteResults must chunk R2 deletes into batches of at most 1,000 keys",
  );
  assert.equal(fakeBucket.objects.size, 0, "deleteGuestStepResults must delete all R2 objects for the build");
  assert.equal(fakeDb.rows.length, 0, "deleteGuestStepResults must delete all DB rows for the build");

  console.log("Guest step store pruning and R2 batch delete checks passed.");
} finally {
  Date.now = realDateNow;
}
