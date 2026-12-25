import assert from "node:assert/strict";
import type { LeaseOwner } from "../lib/finals/custom-types";
import type { GuestAIRecord } from "../lib/finals/guest-store";
import {
  GUEST_OBSERVER_POLL_MS,
  isObservableGuestDraft,
  observeGuestDraftOnce,
  runWithGuestBuildLock,
  type WebLockManagerLike,
} from "../components/finals/guest-ai-lock";

function makeRecord(overrides: Partial<GuestAIRecord> = {}): GuestAIRecord {
  return {
    id: "draft-1",
    course: "pharmacokinetics",
    title: "PK Practice Exam",
    createdAt: 1_000,
    updatedAt: 1_000,
    status: "building",
    continuation: "cont-1",
    build: {
      title: "PK Practice Exam",
      status: "building",
      stage: "drafting",
      readyCount: 1,
      calculationsReady: 0,
      multipleChoiceReady: 1,
      issue: null,
      settings: {
        total: 5,
        multipleChoice: 5,
        calculations: 0,
        focus: { kind: "all" },
        mode: "exam",
      },
    },
    ...overrides,
  };
}

// 1. Poll interval guardrail (1,000 - 1,500 ms)
assert.ok(
  GUEST_OBSERVER_POLL_MS >= 1_000 && GUEST_OBSERVER_POLL_MS <= 1_500,
  `GUEST_OBSERVER_POLL_MS (${GUEST_OBSERVER_POLL_MS}) must be between 1000 and 1500 ms`,
);

// 2. isObservableGuestDraft across all draft states
assert.equal(
  isObservableGuestDraft(undefined),
  false,
  "deleted draft is not observable",
);
assert.equal(
  isObservableGuestDraft(makeRecord()),
  true,
  "active building draft is observable",
);
assert.equal(
  isObservableGuestDraft(makeRecord({ manualPause: true })),
  false,
  "manually paused draft stops observing",
);
assert.equal(
  isObservableGuestDraft(makeRecord({ continuation: undefined })),
  false,
  "draft without continuation stops observing",
);
assert.equal(
  isObservableGuestDraft(makeRecord({ status: "ready", artifact: "tok.sig" })),
  false,
  "ready draft stops observing",
);
assert.equal(
  isObservableGuestDraft(
    makeRecord({ build: { status: "ready", readyCount: 5 } }),
  ),
  false,
  "draft whose build.status is ready stops observing",
);
assert.equal(
  isObservableGuestDraft(
    makeRecord({
      status: "paused",
      build: {
        status: "paused",
        pause: { kind: "provider-timeout", retryAt: Date.now() + 5000 },
      },
    }),
  ),
  true,
  "provider retry pause remains observable",
);
assert.equal(
  isObservableGuestDraft(
    makeRecord({
      status: "paused",
      build: { status: "paused", pause: { kind: "user" } },
    }),
  ),
  false,
  "user pause stops observing",
);
assert.equal(
  isObservableGuestDraft(
    makeRecord({
      status: "paused",
      build: { status: "paused", pause: { kind: "evidence" } },
    }),
  ),
  false,
  "evidence pause stops observing",
);

// 3. Primary tab acquires lock immediately via ifAvailable: true without signal
{
  const seenOptions: Record<string, unknown>[] = [];
  const leaseHistory: (LeaseOwner | null)[] = [];
  let runCalls = 0;
  let syncCalls = 0;
  let waitCalls = 0;
  const locks: WebLockManagerLike = {
    async request(name, options, callback) {
      assert.equal(name, "p2-guest-build:draft-1");
      seenOptions.push({ ...options });
      assert.equal(options.mode, "exclusive");
      assert.equal(options.ifAvailable, true);
      assert.equal(
        "signal" in options,
        false,
        "ifAvailable: true must not be combined with signal",
      );
      await callback({ name });
    },
  };
  const ctrl = new AbortController();
  await runWithGuestBuildLock({
    locks,
    lockName: "p2-guest-build:draft-1",
    signal: ctrl.signal,
    isStopped: () => false,
    run: async () => {
      runCalls++;
    },
    syncRow: async () => {
      syncCalls++;
      return makeRecord();
    },
    setError: () => {},
    setLeaseStatus: (owner) => leaseHistory.push(owner),
    wait: async () => {
      waitCalls++;
    },
    pollMs: 1_250,
  });
  assert.equal(seenOptions.length, 1);
  assert.equal(runCalls, 1, "primary tab runs immediately");
  assert.equal(syncCalls, 0, "primary tab skips observer sync before run()");
  assert.equal(waitCalls, 0, "primary tab has zero observer waits");
  assert.deepEqual(leaseHistory, [null]);
}

// 4. Secondary tab observes IndexedDB progress until primary tab finishes (zero run() calls)
{
  let dbRecord: GuestAIRecord | undefined = makeRecord({
    updatedAt: 1_000,
    build: { status: "building", stage: "drafting", readyCount: 1 },
  });
  let probeCount = 0;
  let runCalls = 0;
  const observedCounts: number[] = [];
  const leaseHistory: (LeaseOwner | null)[] = [];
  const waitDurations: number[] = [];
  const locks: WebLockManagerLike = {
    async request(_name, options, callback) {
      assert.equal(options.ifAvailable, true);
      probeCount++;
      // Simulate Tab A holding the lock throughout the build
      await callback(null);
    },
  };
  const ctrl = new AbortController();
  await runWithGuestBuildLock({
    locks,
    lockName: "p2-guest-build:draft-1",
    signal: ctrl.signal,
    isStopped: () => false,
    run: async () => {
      runCalls++;
    },
    syncRow: async () => {
      const current = dbRecord;
      if (
        current?.build &&
        typeof current.build === "object" &&
        "readyCount" in current.build
      ) {
        observedCounts.push(
          Number((current.build as { readyCount: number }).readyCount),
        );
      }
      return current;
    },
    setError: () => {},
    setLeaseStatus: (owner) => leaseHistory.push(owner),
    wait: async (ms) => {
      waitDurations.push(ms);
      // Simulate Tab A saving progress between observer ticks
      if (probeCount === 1) {
        dbRecord = makeRecord({
          updatedAt: 2_000,
          continuation: "cont-2",
          build: { status: "building", stage: "verifying", readyCount: 3 },
        });
      } else if (probeCount === 2) {
        dbRecord = makeRecord({
          updatedAt: 3_000,
          status: "ready",
          continuation: undefined,
          artifact: "ready-artifact.sig",
          build: { status: "ready", stage: "ready", readyCount: 5 },
        });
      }
    },
  });
  assert.equal(
    runCalls,
    0,
    "secondary tab sends zero build requests while primary tab holds lock",
  );
  assert.deepEqual(
    observedCounts,
    [1, 3, 5],
    "secondary tab observes live progress through completion",
  );
  assert.deepEqual(
    leaseHistory,
    ["other", "other"],
    "secondary tab sets leaseStatus('other') while observing",
  );
  assert.deepEqual(waitDurations, [
    GUEST_OBSERVER_POLL_MS,
    GUEST_OBSERVER_POLL_MS,
  ]);
}

// 5. Secondary tab stops cleanly when primary tab pauses or deletes the draft
for (const scenario of ["pause", "delete"] as const) {
  let dbRecord: GuestAIRecord | undefined = makeRecord();
  let tick = 0;
  let runCalls = 0;
  const locks: WebLockManagerLike = {
    async request(_name, _options, callback) {
      tick++;
      await callback(null);
    },
  };
  const ctrl = new AbortController();
  await runWithGuestBuildLock({
    locks,
    lockName: "p2-guest-build:draft-1",
    signal: ctrl.signal,
    isStopped: () => false,
    run: async () => {
      runCalls++;
    },
    syncRow: async () => dbRecord,
    setError: () => {},
    setLeaseStatus: () => {},
    wait: async () => {
      dbRecord =
        scenario === "pause"
          ? makeRecord({
              manualPause: true,
              build: {
                status: "paused",
                pause: { kind: "user" },
                readyCount: 2,
              },
            })
          : undefined;
    },
  });
  assert.equal(tick, 2, `${scenario} stops observer on next tick`);
  assert.equal(runCalls, 0, `${scenario} makes zero run() calls`);
}

// 6. Primary tab closes/crashes mid-build -> secondary tab acquires lock, clears notice, and runs
{
  let primaryHoldsLock = true;
  let runCalls = 0;
  let probeCount = 0;
  const leaseHistory: (LeaseOwner | null)[] = [];
  const locks: WebLockManagerLike = {
    async request(_name, _options, callback) {
      probeCount++;
      await callback(
        primaryHoldsLock ? null : { name: "p2-guest-build:draft-1" },
      );
    },
  };
  const ctrl = new AbortController();
  await runWithGuestBuildLock({
    locks,
    lockName: "p2-guest-build:draft-1",
    signal: ctrl.signal,
    isStopped: () => false,
    run: async () => {
      runCalls++;
    },
    syncRow: async () =>
      makeRecord({
        continuation: "cont-2",
        build: { status: "building", readyCount: 2 },
      }),
    setError: () => {},
    setLeaseStatus: (owner) => leaseHistory.push(owner),
    wait: async () => {
      // Tab A crashes after first observer tick, releasing Web Lock
      primaryHoldsLock = false;
    },
  });
  assert.equal(
    probeCount,
    2,
    "secondary tab re-probes lock on next observer tick",
  );
  assert.equal(
    runCalls,
    1,
    "secondary tab acquires ownership and runs build after primary crash",
  );
  assert.deepEqual(
    leaseHistory,
    ["other", null],
    "secondary tab shows other-tab notice then clears it on takeover",
  );
}

// 7. Abort mid-wait exits cleanly without invoking run()
{
  let runCalls = 0;
  const ctrl = new AbortController();
  const locks: WebLockManagerLike = {
    async request(_name, _options, callback) {
      await callback(null);
    },
  };
  await runWithGuestBuildLock({
    locks,
    lockName: "p2-guest-build:draft-1",
    signal: ctrl.signal,
    isStopped: () => false,
    run: async () => {
      runCalls++;
    },
    syncRow: async () => makeRecord(),
    setError: () => {},
    setLeaseStatus: () => {},
    wait: async () => {
      ctrl.abort();
    },
  });
  assert.equal(runCalls, 0, "aborted observer exits without calling run()");
}

// 8. Fallback (!navigator.locks) observer helper refreshes row, sets leaseStatus("other"), and exits on ready
{
  const leaseHistory: (LeaseOwner | null)[] = [];
  const errors: string[] = [];
  const waits: number[] = [];
  const active = await observeGuestDraftOnce({
    syncRow: async () =>
      makeRecord({ build: { status: "building", readyCount: 2 } }),
    setError: (msg) => errors.push(msg),
    setLeaseStatus: (owner) => leaseHistory.push(owner),
    wait: async (ms) => {
      waits.push(ms);
    },
  });
  assert.ok(active, "returns active record when still building");
  assert.deepEqual(errors, [""]);
  assert.deepEqual(leaseHistory, ["other"]);
  assert.deepEqual(waits, [GUEST_OBSERVER_POLL_MS]);

  const completed = await observeGuestDraftOnce({
    syncRow: async () =>
      makeRecord({
        status: "ready",
        continuation: undefined,
        artifact: "done.sig",
      }),
    setError: (msg) => errors.push(msg),
    setLeaseStatus: (owner) => leaseHistory.push(owner),
    wait: async (ms) => {
      waits.push(ms);
    },
  });
  assert.equal(
    completed,
    undefined,
    "returns undefined and skips wait once draft becomes ready",
  );
  assert.equal(waits.length, 1, "no extra wait when draft is ready");
}

console.log("Guest AI lock probe & IndexedDB observer verified.");
