import assert from "node:assert/strict";
import {
  BLOCKED_STORAGE_KEY,
  BLOCKED_TTL_MS,
  classifyHttpStatus,
  classifyMergeError,
  clearBlockedFingerprint,
  computeMergeFingerprint,
  computeRetryCooldownMs,
  computeRetryDelayMs,
  createGuestMergeRetryScheduler,
  dispatchGuestMergeComplete,
  extractAttemptIdFromHref,
  extractTutorChatAttemptIds,
  GUEST_DB_NAME,
  GUEST_MERGE_COMPLETE_EVENT,
  type GuestMergeEventDetail,
  isGuestDraftContinuationExpired,
  isPermanentHttpStatus,
  isRetryableConflict,
  isTransientHttpStatus,
  markLocalGuestDataEmpty,
  markLocalGuestDataPresent,
  MAX_AUTO_RETRIES,
  mightHaveLocalGuestData,
  parseRetryAfterMs,
  PermanentMergeError,
  postMergeJson,
  readBlockedFingerprint,
  remapAttemptHref,
  remapGuestTutorChat,
  resolveGuestMergeBannerState,
  shouldRefreshForGuestMerge,
  STUDY_DB_NAME,
  toAttemptIdMap,
  TransientMergeError,
  writeBlockedFingerprint,
} from "../lib/finals/guest-merge";
import { importRecordsBatch } from "../components/finals/GuestMerge";
import {
  clearGuestTutorMarker,
  hasGuestTutorMarker,
  hasGuestTutorSyncHost,
  noteGuestTutorActivity,
  registerGuestTutorSyncHost,
  subscribeGuestTutorSync,
  syncGuestTutor,
  type TutorSyncResult,
} from "../components/chat/tutorSync";

// 1. HTTP status classification
for (const status of [400, 403, 404, 409, 413, 422]) {
  assert.equal(isPermanentHttpStatus(status), true, `HTTP ${status} is permanent`);
  assert.equal(isTransientHttpStatus(status), false, `HTTP ${status} is not transient`);
  assert.equal(classifyHttpStatus(status), "permanent", `HTTP ${status} classifies as permanent`);
}

for (const status of [408, 429, 500, 502, 503, 504]) {
  assert.equal(isPermanentHttpStatus(status), false, `HTTP ${status} is not permanent`);
  assert.equal(isTransientHttpStatus(status), true, `HTTP ${status} is transient`);
  assert.equal(classifyHttpStatus(status), "transient", `HTTP ${status} classifies as transient`);
}

// 2. postMergeJson classification: network error, 408/429/5xx, unreadable JSON, permanent 4xx, ok
const messages = {
  networkError: "Network down",
  unreadableJson: "Bad JSON",
  fallbackError: "Fallback error",
  suffix: "Kept locally.",
};

{
  const offlineFetch = (async () => {
    throw new TypeError("Failed to fetch");
  }) as unknown as typeof fetch;
  const res = await postMergeJson("/api/guest/import", {}, messages, offlineFetch);
  assert.equal(res.kind, "transient");
  assert.equal(res.message, "Network down");
}

{
  const serverErrorFetch = (async () => new Response(JSON.stringify({ error: "Upstream unavailable" }), { status: 503 })) as unknown as typeof fetch;
  const res = await postMergeJson("/api/guest/import", {}, messages, serverErrorFetch);
  assert.equal(res.kind, "transient");
  assert.equal(res.status, 503);
  assert.equal(res.message, "Upstream unavailable Kept locally.");
}

{
  const rateLimitFetch = (async () => new Response("Too many requests", { status: 429 })) as unknown as typeof fetch;
  const res = await postMergeJson("/api/guest/import", {}, messages, rateLimitFetch);
  assert.equal(res.kind, "transient");
  assert.equal(res.status, 429);
}

{
  const badJsonFetch = (async () => new Response("<html>502</html>", { status: 200 })) as unknown as typeof fetch;
  const res = await postMergeJson("/api/guest/import", {}, messages, badJsonFetch);
  assert.equal(res.kind, "transient");
  assert.equal(res.message, "Bad JSON");
}

{
  const expiredDraftFetch = (async () => new Response(JSON.stringify({ error: "This guest draft expired or is invalid." }), { status: 403 })) as unknown as typeof fetch;
  const res = await postMergeJson("/api/guest/import-draft", {}, messages, expiredDraftFetch);
  assert.equal(res.kind, "permanent");
  assert.equal(res.status, 403);
  assert.equal(res.message, "This guest draft expired or is invalid. Kept locally.");
}

{
  const okFetch = (async () => new Response(JSON.stringify({ acknowledgedIds: ["a1"] }), { status: 201 })) as unknown as typeof fetch;
  const res = await postMergeJson<{ acknowledgedIds: string[] }>("/api/guest/import-draft", {}, messages, okFetch);
  assert.equal(res.kind, "ok");
  assert.deepEqual(res.data, { acknowledgedIds: ["a1"] });
}

// 3. Fingerprint tracks per-item AI artifact & attempt IDs and updatedAt timestamps
const baseInput = {
  attempts: [{ id: "att-1", updatedAt: 100 }],
  drills: [{ id: "drill-1", updatedAt: 200 }],
  aiArtifacts: [{ id: "ai-art-1", updatedAt: 300 }],
  aiAttempts: [{ id: "ai-att-1", updatedAt: 400 }],
  drafts: [{ id: "draft-1", updatedAt: 500 }],
  chats: [{ id: "chat-1", updatedAt: 600 }],
};
const fpBase = computeMergeFingerprint(baseInput);
const fpUpdatedArtifact = computeMergeFingerprint({
  ...baseInput,
  aiArtifacts: [{ id: "ai-art-1", updatedAt: 301 }],
});
const fpUpdatedAIAttempt = computeMergeFingerprint({
  ...baseInput,
  aiAttempts: [{ id: "ai-att-1", updatedAt: 401 }],
});
assert.notEqual(fpBase, fpUpdatedArtifact, "in-place AI artifact edit changes fingerprint");
assert.notEqual(fpBase, fpUpdatedAIAttempt, "in-place AI attempt edit changes fingerprint");
const fpStudy = computeMergeFingerprint({ ...baseInput, study: [{ id: "study-1", updatedAt: 700 }] });
const fpStudyUpdated = computeMergeFingerprint({ ...baseInput, study: [{ id: "study-1", updatedAt: 701 }] });
assert.notEqual(fpStudy, fpStudyUpdated, "in-place study item edit changes fingerprint");
assert.notEqual(fpBase, computeMergeFingerprint({ ...baseInput, tutorSync: true }), "tutor sync marker changes fingerprint");
assert.equal(classifyMergeError(new PermanentMergeError("Busy", 409)), "permanent");
assert.equal(classifyMergeError(new Error("Network down")), "transient");

// 4. Blocked fingerprint storage TTL and legacy format handling
function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
    removeItem: (key: string) => { map.delete(key); },
  };
}

const storage = createMemoryStorage();
const t0 = 1_700_000_000_000;
writeBlockedFingerprint(fpBase, storage, t0);
assert.equal(readBlockedFingerprint(storage, t0 + 1_000), fpBase, "fresh blocked fingerprint is read");
assert.equal(readBlockedFingerprint(storage, t0 + BLOCKED_TTL_MS - 1), fpBase, "blocked fingerprint valid just before TTL");
assert.equal(readBlockedFingerprint(storage, t0 + BLOCKED_TTL_MS), null, "blocked fingerprint expires at TTL");
assert.equal(storage.getItem(BLOCKED_STORAGE_KEY), null, "expired blocked fingerprint is removed from storage");

// Legacy raw string without blockedAt is ignored and cleared
storage.setItem(BLOCKED_STORAGE_KEY, fpBase);
assert.equal(readBlockedFingerprint(storage, t0), null, "legacy blocked fingerprint without timestamp is ignored");
assert.equal(storage.getItem(BLOCKED_STORAGE_KEY), null, "legacy blocked fingerprint is cleared");

writeBlockedFingerprint(fpBase, storage, t0);
clearBlockedFingerprint(storage);
assert.equal(storage.getItem(BLOCKED_STORAGE_KEY), null, "clearBlockedFingerprint removes key");

// 5. Expired guest AI draft continuation detection
function encodeContinuation(payload: Record<string, unknown>): string {
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${body}.fakesig`;
}

assert.equal(isGuestDraftContinuationExpired(encodeContinuation({ expiresAt: t0 - 1 }), t0), true, "past expiresAt is expired");
assert.equal(isGuestDraftContinuationExpired(encodeContinuation({ expiresAt: t0 }), t0), true, "equal expiresAt is expired");
assert.equal(isGuestDraftContinuationExpired(encodeContinuation({ expiresAt: t0 + 60_000 }), t0), false, "future expiresAt is active");
assert.equal(isGuestDraftContinuationExpired("not-a-valid-token", t0), false, "malformed token does not throw");
assert.equal(isGuestDraftContinuationExpired(undefined, t0), false, "undefined token is not expired");

// 6. Bounded retry cooldowns
const c0 = computeRetryCooldownMs(0);
const c1 = computeRetryCooldownMs(1);
const c2 = computeRetryCooldownMs(2);
const c10 = computeRetryCooldownMs(10);
assert.ok(c0 > 0 && c1 > c0 && c2 > c1, "retry cooldown increases with attempt index");
assert.ok(c10 <= 30_000, "retry cooldown is bounded");

// 7. Retry-After parsing, retryable 409 classification, and bounded retry delay
assert.equal(parseRetryAfterMs(new Headers({ "Retry-After": "3" })), 3_000);
assert.equal(parseRetryAfterMs(new Headers({ "Retry-After": "0" })), 0);
assert.equal(parseRetryAfterMs(new Headers({ "Retry-After": "120" })), 30_000, "Retry-After is clamped to max cooldown");
assert.equal(parseRetryAfterMs(new Headers({ "Retry-After": "not-a-delay" })), undefined);
assert.equal(parseRetryAfterMs(new Headers()), undefined);
assert.equal(
  parseRetryAfterMs(new Headers({ "Retry-After": new Date(t0 + 5_000).toUTCString() }), t0),
  5_000,
  "HTTP-date Retry-After is parsed relative to now",
);

assert.equal(isRetryableConflict(409, new Headers({ "Retry-After": "3" })), true, "409 with Retry-After is retryable");
assert.equal(isRetryableConflict(409, new Headers()), false, "409 without Retry-After is not retryable");
assert.equal(isRetryableConflict(409, new Headers({ "Retry-After": "invalid" })), false, "409 with invalid Retry-After is not retryable");
assert.equal(isRetryableConflict(400, new Headers({ "Retry-After": "3" })), false, "400 with Retry-After remains non-retryable");
assert.equal(classifyHttpStatus(409, new Headers({ "Retry-After": "3" })), "transient");
assert.equal(classifyHttpStatus(409, new Headers()), "permanent");
assert.equal(classifyHttpStatus(409), "permanent");

assert.equal(computeRetryDelayMs(0, 3_000), 3_000, "first retry respects server Retry-After");
assert.equal(computeRetryDelayMs(1, 3_000), 4_000, "subsequent retry respects exponential backoff floor");
assert.equal(computeRetryDelayMs(2, 3_000), 16_000, "third retry respects exponential backoff");
assert.equal(computeRetryDelayMs(0, 90_000), 30_000, "server Retry-After is bounded");
assert.equal(computeRetryDelayMs(0, undefined), c0, "missing Retry-After falls back to backoff");

// 8. postMergeJson distinguishes retryable 409 from permanent 409
{
  const retryableConflictFetch = (async () =>
    new Response(JSON.stringify({ error: "Finish the guest response before syncing Tutor chats." }), {
      status: 409,
      headers: { "Retry-After": "3" },
    })) as unknown as typeof fetch;
  const res = await postMergeJson("/api/finals/tutor-import", {}, messages, retryableConflictFetch);
  assert.equal(res.kind, "transient", "409 with Retry-After classifies as transient in postMergeJson");
  if (res.kind === "transient") {
    assert.equal(res.status, 409);
    assert.equal(res.retryAfterMs, 3_000);
  }
}

{
  const permanentConflictFetch = (async () =>
    new Response(JSON.stringify({ error: "This guest draft conflicts with an existing saved exam." }), {
      status: 409,
    })) as unknown as typeof fetch;
  const res = await postMergeJson("/api/guest/import-draft", {}, messages, permanentConflictFetch);
  assert.equal(res.kind, "permanent", "409 without Retry-After remains permanent in postMergeJson");
  if (res.kind === "permanent") {
    assert.equal(res.status, 409);
  }
}

// 9. syncGuestTutor handles retryable 409 as TransientMergeError, preserves marker/session state, and imports after run ends
{
  const localMem = createMemoryStorage();
  const sessionMem = createMemoryStorage();
  const prevLocal = globalThis.localStorage;
  const prevSession = globalThis.sessionStorage;
  const prevFetch = globalThis.fetch;

  Object.defineProperty(globalThis, "localStorage", { value: localMem, configurable: true, writable: true });
  Object.defineProperty(globalThis, "sessionStorage", { value: sessionMem, configurable: true, writable: true });

  try {
    clearGuestTutorMarker();
    noteGuestTutorActivity();
    assert.equal(hasGuestTutorMarker(), true, "marker is set after guest tutor activity");

    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: "Finish the guest response before syncing Tutor chats." }), {
          status: 409,
          headers: { "Retry-After": "3" },
        });
      }
      return new Response(JSON.stringify({ status: "imported", threads: 1, skills: 2, imported: 3 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    await assert.rejects(
      () => syncGuestTutor(),
      (err: unknown) => {
        assert.ok(err instanceof TransientMergeError, "retryable 409 must throw TransientMergeError");
        assert.equal(err.status, 409);
        assert.equal(err.retryAfterMs, 3_000);
        assert.equal(err.message, "Finish the guest response before syncing Tutor chats.");
        return true;
      },
    );
    assert.equal(hasGuestTutorMarker(), true, "marker must remain set after retryable 409");
    assert.equal(sessionMem.getItem("p2-tutor-sync-checked"), null, "session must remain unchecked after retryable 409");

    // Once the active run ends, retry imports cleanly, clears marker, and notifies subscribers
    const notified: TutorSyncResult[] = [];
    const unsubscribe = subscribeGuestTutorSync((result) => {
      notified.push(result);
    });
    try {
      const imported = await syncGuestTutor();
      assert.equal(imported.status, "imported");
      assert.equal(imported.threads, 1);
      assert.equal(imported.skills, 2);
      assert.equal(imported.imported, 3);
      assert.equal(hasGuestTutorMarker(), false, "marker clears after successful import");
      assert.equal(sessionMem.getItem("p2-tutor-sync-checked"), "1", "session is marked checked after import");
      assert.equal(notified.length, 1, "imported sync notifies subscribers once");
      assert.deepEqual(notified[0], imported, "subscriber receives TutorSyncResult");

      // Skipped/empty/missing_session syncs must not trigger imported notifications
      const skipped = await syncGuestTutor();
      assert.equal(skipped.status, "skipped");
      assert.equal(notified.length, 1, "skipped sync does not emit imported notification");

      noteGuestTutorActivity();
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ status: "missing_session" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })) as unknown as typeof fetch;
      const expired = await syncGuestTutor({ force: true });
      assert.equal(expired.status, "missing_session");
      assert.equal(expired.expiredSession, true);
      assert.equal(notified.length, 1, "missing_session does not emit imported notification");

      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ status: "empty", threads: 0, skills: 0, imported: 0 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })) as unknown as typeof fetch;
      const empty = await syncGuestTutor({ force: true });
      assert.equal(empty.status, "empty");
      assert.equal(notified.length, 1, "empty sync does not emit imported notification");
    } finally {
      unsubscribe();
    }

    // Unsubscribed listener no longer receives notifications
    noteGuestTutorActivity();
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ status: "imported", threads: 1, skills: 0, imported: 1 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;
    await syncGuestTutor({ force: true });
    assert.equal(notified.length, 1, "unsubscribed listener does not receive further notifications");

    // Host registration tracks active GuestMerge ownership idempotently
    assert.equal(hasGuestTutorSyncHost(), false, "no sync host registered initially");
    const unregisterA = registerGuestTutorSyncHost();
    const unregisterB = registerGuestTutorSyncHost();
    assert.equal(hasGuestTutorSyncHost(), true, "sync host active when registered");
    unregisterA();
    unregisterA();
    assert.equal(hasGuestTutorSyncHost(), true, "duplicate unregister does not release another host");
    unregisterB();
    assert.equal(hasGuestTutorSyncHost(), false, "sync host inactive after all hosts unregister");

    // Non-retryable 409 (without Retry-After), e.g. Tutor Chat account limit, throws PermanentMergeError
    // and preserves the guest tutor marker for manual retry once the student frees space.
    clearGuestTutorMarker();
    noteGuestTutorActivity();
    const limitMessage = "Tutor Chat account limit reached. Delete old threads, skills, or files before importing guest chats.";
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: limitMessage }), { status: 409 })) as unknown as typeof fetch;
    await assert.rejects(
      () => syncGuestTutor(),
      (err: unknown) => {
        assert.ok(err instanceof PermanentMergeError, "409 without Retry-After must throw PermanentMergeError");
        assert.equal(err.status, 409);
        assert.equal(err.message, limitMessage);
        return true;
      },
    );
    assert.equal(hasGuestTutorMarker(), true, "marker must remain set after permanent 409 for manual retry");
    assert.equal(sessionMem.getItem("p2-tutor-sync-checked"), null, "session must remain unchecked after permanent 409");

    // Manual retry (force: true) after freeing space imports cleanly and clears the marker
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ status: "imported", threads: 1, skills: 0, imported: 1 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;
    const retried = await syncGuestTutor({ force: true });
    assert.equal(retried.status, "imported");
    assert.equal(retried.threads, 1);
    assert.equal(hasGuestTutorMarker(), false, "marker clears after manual retry succeeds");
    assert.equal(sessionMem.getItem("p2-tutor-sync-checked"), "1", "session is marked checked after manual retry succeeds");
  } finally {
    clearGuestTutorMarker();
    globalThis.fetch = prevFetch;
    Object.defineProperty(globalThis, "localStorage", { value: prevLocal, configurable: true, writable: true });
    Object.defineProperty(globalThis, "sessionStorage", { value: prevSession, configurable: true, writable: true });
  }
}

// 10. Bounded retry timer scheduler: post-run import, retry cap, manual retry reset, and unmount disposal
{
  let now = 1_000;
  let nextId = 1;
  const activeTimers = new Map<number, { fn: () => void; at: number; delay: number }>();
  const fakeTimers = {
    setTimeout: (fn: () => void, delayMs: number) => {
      const id = nextId++;
      activeTimers.set(id, { fn, at: now + delayMs, delay: delayMs });
      return id;
    },
    clearTimeout: (id: number) => {
      activeTimers.delete(id);
    },
    now: () => now,
  };

  // 10a. Successful post-run import via scheduled timer without writing blocked fingerprint
  const testStorage = createMemoryStorage();
  writeBlockedFingerprint(fpBase, testStorage, now);
  let activeRun = true;
  let errorBanner = "";
  let statusBanner = "";
  let retryCount = 0;

  const runMerge = () => {
    retryCount += 1;
    errorBanner = "";
    if (activeRun) {
      errorBanner = "Finish the guest response before syncing Tutor chats.";
      clearBlockedFingerprint(testStorage);
      scheduler.scheduleAfterFailure(3_000);
      return;
    }
    clearBlockedFingerprint(testStorage);
    scheduler.reset();
    statusBanner = "1 guest Tutor thread was imported into your account.";
  };

  const scheduler = createGuestMergeRetryScheduler(runMerge, { timers: fakeTimers });
  runMerge();
  assert.equal(errorBanner, "Finish the guest response before syncing Tutor chats.");
  assert.equal(readBlockedFingerprint(testStorage, now), null, "active-run conflict must clear blocked fingerprint");
  assert.equal(activeTimers.size, 1, "transient active-run conflict schedules a retry timer");
  const [firstTimer] = [...activeTimers.values()];
  assert.equal(firstTimer.delay, 3_000, "first timer uses server Retry-After delay");

  // Guest run finishes before timer fires
  activeRun = false;
  now += 3_000;
  activeTimers.clear();
  firstTimer.fn();
  assert.equal(retryCount, 2, "scheduled retry executed automatically");
  assert.equal(errorBanner, "", "error banner clears after successful scheduled import");
  assert.equal(statusBanner, "1 guest Tutor thread was imported into your account.");
  assert.equal(activeTimers.size, 0, "no pending timers remain after success");

  // 10b. Bounded retry budget (MAX_AUTO_RETRIES) and backoff progression
  const delays: number[] = [];
  const boundedScheduler = createGuestMergeRetryScheduler(
    () => {
      const d = boundedScheduler.scheduleAfterFailure(3_000);
      if (d !== null) delays.push(d);
    },
    { timers: fakeTimers },
  );
  const d0 = boundedScheduler.scheduleAfterFailure(3_000);
  assert.equal(d0, 3_000);
  delays.push(d0);
  for (let i = 0; i < MAX_AUTO_RETRIES + 2; i++) {
    const entry = [...activeTimers.entries()][0];
    if (!entry) break;
    const [id, timer] = entry;
    now = timer.at;
    activeTimers.delete(id);
    timer.fn();
  }
  assert.deepEqual(delays, [3_000, 4_000, 16_000], "retries follow Retry-After then exponential backoff up to MAX_AUTO_RETRIES");
  assert.equal(boundedScheduler.getState().retries, MAX_AUTO_RETRIES);
  assert.equal(activeTimers.size, 0, "no timers scheduled after retry budget is exhausted");

  // 10c. Manual retry (reset) cancels pending timer and resets retry counter
  let manualFired = 0;
  const manualScheduler = createGuestMergeRetryScheduler(() => { manualFired += 1; }, { timers: fakeTimers });
  manualScheduler.scheduleAfterFailure(3_000);
  assert.equal(activeTimers.size, 1);
  manualScheduler.reset();
  assert.equal(activeTimers.size, 0, "manual retry reset cancels pending timer");
  assert.equal(manualScheduler.getState().retries, 0);
  assert.equal(manualFired, 0);

  // 10d. Unmount (dispose) cancels pending timer and blocks post-unmount scheduling
  let unmountFired = 0;
  const unmountScheduler = createGuestMergeRetryScheduler(() => { unmountFired += 1; }, { timers: fakeTimers });
  unmountScheduler.scheduleAfterFailure(3_000);
  assert.equal(activeTimers.size, 1);
  unmountScheduler.dispose();
  assert.equal(activeTimers.size, 0, "dispose cancels pending timer on unmount");
  assert.equal(unmountScheduler.scheduleAfterFailure(3_000), null, "disposed scheduler refuses new timers");
  assert.equal(activeTimers.size, 0);
  assert.equal(unmountFired, 0);
}

// 11. Inline recovery banner and retry-lifecycle invariants
const fs = await import("node:fs");
const path = await import("node:path");
const guestMergeSrc = fs.readFileSync(path.join(process.cwd(), "components/finals/GuestMerge.tsx"), "utf8");
const tutorSyncSrc = fs.readFileSync(path.join(process.cwd(), "components/chat/tutorSync.ts"), "utf8");

assert.ok(!/<details[\s>]/i.test(guestMergeSrc), "GuestMerge must not hide recovery controls inside <details>");
assert.ok(!/<summary[\s>]/i.test(guestMergeSrc), "GuestMerge must not use a <summary> disclosure toggle");
assert.ok(guestMergeSrc.includes('role="alert"'), "GuestMerge must render an inline role=\"alert\" banner");
assert.ok(guestMergeSrc.includes('className="import-error-banner import-notice-banner" role="status"'), "GuestMerge must render an inline actionable role=\"status\" notice banner");
assert.ok(guestMergeSrc.includes("resolveGuestMergeBannerState("), "GuestMerge must derive banner mode and CTA order from resolveGuestMergeBannerState");
assert.ok(guestMergeSrc.includes('setErrorKind("permanent")'), "GuestMerge must mark permanent failures for Export-first CTA ordering");
assert.ok(guestMergeSrc.includes('setErrorKind("transient")'), "GuestMerge must mark transient failures for Retry-first CTA ordering");
assert.ok(guestMergeSrc.includes("setUnimportableCount(0)"), "GuestMerge must reset unimportableCount when clearing browser guest data");
assert.ok(guestMergeSrc.includes("Retry import"), "GuestMerge must expose Retry import");
assert.ok(guestMergeSrc.includes("Export backup"), "GuestMerge must expose Export backup");
assert.ok(guestMergeSrc.includes("Remove browser guest data"), "GuestMerge must expose Remove browser guest data");

// 11b. Banner mode and CTA ordering across transient error, permanent error, status-only unimportable notice, plain status, syncing, and hidden states
{
  const transientBanner = resolveGuestMergeBannerState({
    error: "Connection dropped while syncing guest progress.",
    errorKind: "transient",
    status: "",
    pending: 2,
    unimportableCount: 0,
  });
  assert.equal(transientBanner.mode, "error");
  assert.equal(transientBanner.role, "alert");
  assert.deepEqual(transientBanner.actions, [
    { id: "retry", variant: "primary" },
    { id: "export", variant: "secondary" },
    { id: "remove", variant: "link" },
  ], "transient error keeps Retry import as primary CTA");

  const defaultErrorBanner = resolveGuestMergeBannerState({
    error: "Sync interrupted.",
    errorKind: null,
    status: "",
    pending: 1,
    unimportableCount: 0,
  });
  assert.deepEqual(defaultErrorBanner.actions, transientBanner.actions, "null errorKind defaults to transient CTA ordering");

  const permanentBanner = resolveGuestMergeBannerState({
    error: "Your guest Tutor session expired or its cookie is missing.",
    errorKind: "permanent",
    status: "",
    pending: 1,
    unimportableCount: 0,
  });
  assert.equal(permanentBanner.mode, "error");
  assert.equal(permanentBanner.role, "alert");
  assert.deepEqual(permanentBanner.actions, [
    { id: "export", variant: "primary" },
    { id: "retry", variant: "secondary" },
    { id: "remove", variant: "link" },
  ], "permanent error promotes Export backup to primary and demotes Retry import to secondary");

  const unimportableNotice = resolveGuestMergeBannerState({
    error: "",
    errorKind: null,
    status: "1 local-only guest attempt remains in this browser and is not imported.",
    pending: 0,
    unimportableCount: 1,
  });
  assert.equal(unimportableNotice.mode, "notice");
  assert.equal(unimportableNotice.role, "status");
  assert.deepEqual(unimportableNotice.actions, [
    { id: "export", variant: "primary" },
    { id: "remove", variant: "link" },
  ], "status-only unimportable notice exposes Export backup and Remove browser guest data without Retry import");

  const combinedImportedAndUnimportable = resolveGuestMergeBannerState({
    error: "",
    errorKind: null,
    status: "2 guest attempts were imported into your account. 1 local-only guest attempt remains in this browser and is not imported.",
    pending: 0,
    unimportableCount: 1,
  });
  assert.equal(combinedImportedAndUnimportable.mode, "notice", "combined imported + unimportable status uses actionable notice banner");
  assert.equal(combinedImportedAndUnimportable.role, "status");
  assert.deepEqual(combinedImportedAndUnimportable.actions, unimportableNotice.actions);

  const plainStatus = resolveGuestMergeBannerState({
    error: "",
    errorKind: null,
    status: "Guest study data was removed from this browser.",
    pending: 0,
    unimportableCount: 0,
  });
  assert.equal(plainStatus.mode, "status");
  assert.equal(plainStatus.role, "status");
  assert.deepEqual(plainStatus.actions, [], "plain status confirmation renders without cleanup actions");

  const syncingStatus = resolveGuestMergeBannerState({
    error: "",
    errorKind: null,
    status: "",
    pending: 3,
    unimportableCount: 1,
  });
  assert.equal(syncingStatus.mode, "syncing");
  assert.equal(syncingStatus.role, "status");
  assert.deepEqual(syncingStatus.actions, [], "active syncing status renders without cleanup actions");

  const hiddenBanner = resolveGuestMergeBannerState({
    error: "",
    errorKind: null,
    status: "",
    pending: 0,
    unimportableCount: 0,
  });
  assert.equal(hiddenBanner.mode, "hidden");
  assert.equal(hiddenBanner.role, null);
  assert.deepEqual(hiddenBanner.actions, []);
}

const catchStart = guestMergeSrc.lastIndexOf("} catch (cause) {");
const finallyStart = guestMergeSrc.indexOf("} finally {", catchStart);
assert.ok(catchStart !== -1 && finallyStart > catchStart, "GuestMerge must have a catch/finally block in run()");
const catchBlock = guestMergeSrc.slice(catchStart, finallyStart);
assert.ok(!catchBlock.includes("writeBlockedFingerprint"), "GuestMerge must never persist blockedKey inside the transient catch block");

assert.ok(!/reload/i.test(tutorSyncSrc), "tutorSync must not instruct students to reload on failure");

// 12. Lightweight guest data presence probe (indexedDB.databases + localStorage fallback)
{
  const probeStorage = createMemoryStorage();
  const emptyIdb = { databases: async () => [] };
  const guestDbIdb = { databases: async () => [{ name: GUEST_DB_NAME, version: 6 }] };
  const studyDbIdb = { databases: async () => [{ name: STUDY_DB_NAME, version: 1 }] };
  const otherDbIdb = { databases: async () => [{ name: "unrelated-db", version: 1 }] };
  const throwingIdb = { databases: async () => { throw new Error("SecurityError"); } };
  const legacyIdb = {} as Pick<IDBFactory, "databases">;

  assert.equal(
    await mightHaveLocalGuestData({ hasTutorMarker: false, storage: probeStorage, indexedDB: emptyIdb }),
    false,
    "signed-in user with no markers and empty indexedDB skips guest-store",
  );
  assert.equal(
    await mightHaveLocalGuestData({ hasTutorMarker: false, storage: probeStorage, indexedDB: otherDbIdb }),
    false,
    "unrelated IndexedDB databases do not trigger guest-store",
  );
  assert.equal(
    await mightHaveLocalGuestData({ hasTutorMarker: true, storage: probeStorage, indexedDB: emptyIdb }),
    true,
    "guest tutor marker triggers guest-store check",
  );
  assert.equal(
    await mightHaveLocalGuestData({ hasTutorMarker: false, storage: probeStorage, indexedDB: guestDbIdb }),
    true,
    "existing p2-finals-guest-v1 database triggers guest-store",
  );
  assert.equal(
    await mightHaveLocalGuestData({ hasTutorMarker: false, storage: probeStorage, indexedDB: studyDbIdb }),
    true,
    "existing finals-study-v1 database triggers guest-store",
  );
  assert.equal(
    await mightHaveLocalGuestData({ hasTutorMarker: false, storage: probeStorage, indexedDB: throwingIdb }),
    true,
    "failing indexedDB.databases() fails safe and triggers guest-store",
  );
  assert.equal(
    await mightHaveLocalGuestData({ hasTutorMarker: false, storage: probeStorage, indexedDB: legacyIdb }),
    true,
    "browsers without indexedDB.databases() fail safe when marker is unset",
  );
  markLocalGuestDataEmpty(probeStorage);
  assert.equal(
    await mightHaveLocalGuestData({ hasTutorMarker: false, storage: probeStorage, indexedDB: legacyIdb }),
    false,
    "browsers without indexedDB.databases() skip guest-store once verified empty",
  );
  assert.equal(
    await mightHaveLocalGuestData({ hasTutorMarker: false, storage: probeStorage, indexedDB: studyDbIdb }),
    false,
    "empty marker skips guest-store even when the shared signed-in finals-study-v1 database exists",
  );
  assert.equal(
    await mightHaveLocalGuestData({ hasTutorMarker: false, storage: probeStorage, indexedDB: guestDbIdb }),
    false,
    "empty marker skips guest-store even when an empty p2-finals-guest-v1 database remains",
  );
  markLocalGuestDataPresent(probeStorage);
  assert.equal(
    await mightHaveLocalGuestData({ hasTutorMarker: false, storage: probeStorage, indexedDB: emptyIdb }),
    true,
    "explicit localStorage presence marker triggers guest-store",
  );
  markLocalGuestDataEmpty(probeStorage);
  writeBlockedFingerprint(fpBase, probeStorage, t0);
  assert.equal(
    await mightHaveLocalGuestData({ hasTutorMarker: false, storage: probeStorage, indexedDB: emptyIdb, now: t0 + 1_000 }),
    true,
    "active blocked fingerprint triggers guest-store",
  );
  clearBlockedFingerprint(probeStorage);
  assert.equal(
    await mightHaveLocalGuestData({ hasTutorMarker: false, storage: probeStorage, indexedDB: null }),
    false,
    "missing indexedDB without markers skips guest-store",
  );
}

// 13. Course Tutor GuestMerge mount and ChatDesk refresh coordination invariants
const coursePageSrc = fs.readFileSync(path.join(process.cwd(), "app/courses/[course]/page.tsx"), "utf8");
const chatDeskSrc = fs.readFileSync(path.join(process.cwd(), "components/chat/ChatDesk.tsx"), "utf8");
const globalsCssSrc = fs.readFileSync(path.join(process.cwd(), "app/globals.css"), "utf8");

const tutorBranchStart = coursePageSrc.indexOf("if (isTutor) {");
const tutorBranchEnd = coursePageSrc.indexOf("const objectives = finalObjectives(", tutorBranchStart);
assert.ok(tutorBranchStart !== -1 && tutorBranchEnd > tutorBranchStart, "CoursePage must have an isTutor branch");
const tutorBranchSrc = coursePageSrc.slice(tutorBranchStart, tutorBranchEnd);
assert.ok(tutorBranchSrc.includes("course-tutor-chrome"), "isTutor branch must render .course-tutor-chrome");
assert.ok(tutorBranchSrc.includes("{user && <GuestMerge />}"), "isTutor branch must mount GuestMerge for signed-in users");

assert.ok(guestMergeSrc.includes("registerGuestTutorSyncHost()"), "GuestMerge must register itself as the guest tutor sync host");
assert.ok(chatDeskSrc.includes("hasGuestTutorSyncHost()"), "ChatDesk must defer sync error reporting when GuestMerge owns sync");
assert.ok(chatDeskSrc.includes("subscribeGuestTutorSync("), "ChatDesk must subscribe to imported guest tutor sync completions");
assert.ok(globalsCssSrc.includes(".course-tutor-chrome .import-status"), "globals.css must style .course-tutor-chrome .import-status");


// 14. Course-scoped guest-merge completion event contract and panel filtering
{
  const target = new EventTarget();
  const received: CustomEvent<GuestMergeEventDetail>[] = [];
  target.addEventListener(GUEST_MERGE_COMPLETE_EVENT, (event) => {
    received.push(event as CustomEvent<GuestMergeEventDetail>);
  });

  assert.equal(dispatchGuestMergeComplete({ courses: ["pk"], categories: ["attempts"] }, null), false, "null target does not throw");
  assert.equal(
    dispatchGuestMergeComplete(
      { courses: ["pk", "pk", "", "ph"], categories: ["attempts", "ai", "attempts"] },
      target,
    ),
    true,
    "dispatches custom event on target",
  );
  assert.equal(received.length, 1);
  assert.deepEqual(received[0].detail, {
    courses: ["pk", "ph"],
    categories: ["attempts", "ai"],
  }, "deduplicates courses and categories and strips empty course strings");

  // Course and category filtering
  const attemptsEvent = new CustomEvent<GuestMergeEventDetail>(GUEST_MERGE_COMPLETE_EVENT, {
    detail: { courses: ["pharmacokinetics"], categories: ["attempts"] },
  });
  assert.equal(shouldRefreshForGuestMerge(attemptsEvent, "pharmacokinetics", ["attempts"]), true, "Review refreshes for matching course attempts");
  assert.equal(shouldRefreshForGuestMerge(attemptsEvent, "pharmacy-practice-iii", ["attempts"]), false, "Review ignores attempts from another course");
  assert.equal(shouldRefreshForGuestMerge(attemptsEvent, "pharmacokinetics", ["ai", "attempts"]), true, "CustomExams refreshes coverage for matching course attempts");
  assert.equal(shouldRefreshForGuestMerge(attemptsEvent, "pharmacokinetics", ["study"]), false, "useStudy ignores attempts-only merge event");

  const aiOnlyEvent = new CustomEvent<GuestMergeEventDetail>(GUEST_MERGE_COMPLETE_EVENT, {
    detail: { courses: ["pharmacokinetics"], categories: ["ai"] },
  });
  assert.equal(shouldRefreshForGuestMerge(aiOnlyEvent, "pharmacokinetics", ["ai", "attempts"]), true, "CustomExams refreshes for matching course AI records");
  assert.equal(shouldRefreshForGuestMerge(aiOnlyEvent, "pharmacokinetics", ["attempts"]), false, "Review ignores AI artifact/draft-only merge event");
  assert.equal(shouldRefreshForGuestMerge(aiOnlyEvent, "pharmacy-practice-iii", ["ai", "attempts"]), false, "CustomExams ignores AI records from another course");

  const studyEvent = new CustomEvent<GuestMergeEventDetail>(GUEST_MERGE_COMPLETE_EVENT, {
    detail: { courses: ["pharmacokinetics"], categories: ["study"] },
  });
  assert.equal(shouldRefreshForGuestMerge(studyEvent, "pharmacokinetics", ["study"]), true, "useStudy refreshes for matching course study items");
  assert.equal(shouldRefreshForGuestMerge(studyEvent, "pharmacy-practice-iii", ["study"]), false, "useStudy ignores study items from another course");
  assert.equal(shouldRefreshForGuestMerge(studyEvent, "", ["study"]), false, "inactive empty course never refreshes");

  // Fallback when courses is omitted vs explicitly empty
  const omittedCoursesEvent = new CustomEvent<GuestMergeEventDetail>(GUEST_MERGE_COMPLETE_EVENT, {
    detail: { categories: ["attempts"] },
  });
  assert.equal(shouldRefreshForGuestMerge(omittedCoursesEvent, "pharmacokinetics", ["attempts"]), true, "omitted courses falls back to refreshing active course");
  assert.equal(shouldRefreshForGuestMerge(omittedCoursesEvent, "pharmacokinetics", ["study"]), false, "omitted courses still filters by category");
  assert.equal(shouldRefreshForGuestMerge(omittedCoursesEvent, "", ["attempts"]), false, "omitted courses does not refresh empty course");

  const emptyCoursesEvent = new CustomEvent<GuestMergeEventDetail>(GUEST_MERGE_COMPLETE_EVENT, {
    detail: { courses: [], categories: ["attempts"] },
  });
  assert.equal(shouldRefreshForGuestMerge(emptyCoursesEvent, "pharmacokinetics", ["attempts"]), false, "explicitly empty courses list does not refresh");

  const bareEvent = new Event(GUEST_MERGE_COMPLETE_EVENT);
  assert.equal(shouldRefreshForGuestMerge(bareEvent, "pharmacokinetics", ["study"]), true, "bare event without detail falls back to refresh");
  assert.equal(shouldRefreshForGuestMerge(bareEvent, "", ["study"]), false, "bare event does not refresh empty course");

  // Source wiring invariants across GuestMerge, Review, CustomExams, and useStudy
  const reviewSrc = fs.readFileSync(path.join(process.cwd(), "components/finals/Review.tsx"), "utf8");
  const customExamsSrc = fs.readFileSync(path.join(process.cwd(), "components/finals/CustomExams.tsx"), "utf8");
  const useStudySrc = fs.readFileSync(path.join(process.cwd(), "components/finals/useStudy.ts"), "utf8");

  assert.ok(guestMergeSrc.includes("dispatchGuestMergeComplete"), "GuestMerge must dispatch guest-merge completion event");
  assert.ok(guestMergeSrc.includes("router.refresh()"), "GuestMerge must keep router.refresh()");
  assert.ok(catchBlock.includes("notifyImported()"), "GuestMerge catch block must notify panels on partial import");
  assert.ok(reviewSrc.includes("GUEST_MERGE_COMPLETE_EVENT") && reviewSrc.includes("shouldRefreshForGuestMerge"), "Review must subscribe to GUEST_MERGE_COMPLETE_EVENT");
  assert.ok(customExamsSrc.includes("GUEST_MERGE_COMPLETE_EVENT") && customExamsSrc.includes("shouldRefreshForGuestMerge"), "CustomExams must subscribe to GUEST_MERGE_COMPLETE_EVENT");
  assert.ok(useStudySrc.includes("GUEST_MERGE_COMPLETE_EVENT") && useStudySrc.includes("shouldRefreshForGuestMerge"), "useStudy must subscribe to GUEST_MERGE_COMPLETE_EVENT");
}

// 15. importRecordsBatch: split on HTTP 422 and multi-record HTTP 500, preserve local records on single-record HTTP 500
{
  type TestRecord = { id: string; course: string };
  const batch4: TestRecord[] = [
    { id: "r1", course: "pharmacokinetics" },
    { id: "r2", course: "pharmacokinetics" },
    { id: "r3", course: "pharmacokinetics" },
    { id: "r4", course: "pharmacokinetics" },
  ];

  // 15a. Multi-record HTTP 422 splits in half and succeeds
  const calls422: string[][] = [];
  const acked422: string[] = [];
  const rejected422: Array<string | undefined> = [];
  const events422: string[] = [];
  const count422 = await importRecordsBatch({
    route: "/api/guest/import-drill",
    batch: batch4,
    onBeforeAcknowledge: ({ attemptIdMap }, ids) => {
      events422.push(`remap:${[...ids].join(",")}:${JSON.stringify(attemptIdMap)}`);
    },
    acknowledge: async (recs) => {
      const ids = recs.map((r) => r.id);
      events422.push(`ack:${ids.join(",")}`);
      acked422.push(...ids);
      return ids;
    },
    onRejected: (reason) => rejected422.push(reason),
    post: (async <T>(_url: string, body: unknown) => {
      const records = (body as { records: TestRecord[] }).records;
      calls422.push(records.map((r) => r.id));
      if (records.length > 2) {
        return { kind: "permanent" as const, status: 422, message: "Too many review sources in a single batch." };
      }
      const attemptIdMap = Object.fromEntries(records.map((r) => [r.id, `srv-${r.id}`]));
      return { kind: "ok" as const, data: { acknowledgedIds: records.map((r) => r.id), attemptIdMap } as T };
    }) as typeof postMergeJson,
  });
  assert.equal(count422, 4);
  assert.deepEqual(calls422, [["r1", "r2", "r3", "r4"], ["r1", "r2"], ["r3", "r4"]]);
  assert.deepEqual(acked422, ["r1", "r2", "r3", "r4"]);
  assert.deepEqual(rejected422, [], "splitting a 422 batch that succeeds must not mark records rejected");
  assert.deepEqual(
    events422,
    [
      'remap:r1,r2:{"r1":"srv-r1","r2":"srv-r2"}',
      "ack:r1,r2",
      'remap:r3,r4:{"r3":"srv-r3","r4":"srv-r4"}',
      "ack:r3,r4",
    ],
    "onBeforeAcknowledge must receive attemptIdMap before acknowledge deletes local records, including across split batches",
  );

  // 15b. Multi-record HTTP 500 splits in half and succeeds
  const calls500: string[][] = [];
  const acked500: string[] = [];
  const count500 = await importRecordsBatch({
    route: "/api/guest/import-drill",
    batch: batch4,
    acknowledge: async (recs) => {
      const ids = recs.map((r) => r.id);
      acked500.push(...ids);
      return ids;
    },
    post: (async <T>(_url: string, body: unknown) => {
      const records = (body as { records: TestRecord[] }).records;
      calls500.push(records.map((r) => r.id));
      if (records.length > 2) {
        return { kind: "transient" as const, status: 500, message: "Worker subrequest limit exceeded." };
      }
      return { kind: "ok" as const, data: { acknowledgedIds: records.map((r) => r.id) } as T };
    }) as typeof postMergeJson,
  });
  assert.equal(count500, 4);
  assert.deepEqual(calls500, [["r1", "r2", "r3", "r4"], ["r1", "r2"], ["r3", "r4"]]);
  assert.deepEqual(acked500, ["r1", "r2", "r3", "r4"]);

  // 15c. Multi-record HTTP 500 where one single record still fails with HTTP 500:
  //      healthy records are acknowledged, and the failing single record throws TransientMergeError (never permanently rejected).
  const ackedPartial500: string[] = [];
  const rejectedPartial500: Array<string | undefined> = [];
  await assert.rejects(
    () => importRecordsBatch({
      route: "/api/guest/import-drill",
      batch: batch4.slice(0, 2),
      acknowledge: async (recs) => {
        const ids = recs.map((r) => r.id);
        ackedPartial500.push(...ids);
        return ids;
      },
      onRejected: (reason) => rejectedPartial500.push(reason),
      post: (async <T>(_url: string, body: unknown) => {
        const records = (body as { records: TestRecord[] }).records;
        if (records.some((r) => r.id === "r2")) {
          return { kind: "transient" as const, status: 500, message: "Server error on r2" };
        }
        return { kind: "ok" as const, data: { acknowledgedIds: records.map((r) => r.id) } as T };
      }) as typeof postMergeJson,
    }),
    (err: unknown) => err instanceof TransientMergeError && err.status === 500,
    "single-record HTTP 500 after split must throw TransientMergeError so local drill remains safe for retry",
  );
  assert.deepEqual(ackedPartial500, ["r1"], "healthy sibling record is acknowledged before failing single record throws");
  assert.deepEqual(rejectedPartial500, [], "single-record HTTP 500 must not call onRejected");

  // 15d. Non-500 transient error (e.g. HTTP 503) does not split multi-record batches
  const calls503: string[][] = [];
  await assert.rejects(
    () => importRecordsBatch({
      route: "/api/guest/import-drill",
      batch: batch4,
      acknowledge: async () => [],
      post: (async (_url: string, body: unknown) => {
        const records = (body as { records: TestRecord[] }).records;
        calls503.push(records.map((r) => r.id));
        return { kind: "transient" as const, status: 503, message: "Service unavailable" };
      }) as typeof postMergeJson,
    }),
    (err: unknown) => err instanceof TransientMergeError && err.status === 503,
  );
  assert.deepEqual(calls503, [["r1", "r2", "r3", "r4"]], "HTTP 503 must not split multi-record batches");
}

// 16. Attempt ID href/chat remapping helpers and GuestMerge ordering invariants
{
  const idMap = toAttemptIdMap({
    "raw-premade-1": "srv-premade-1",
    "raw-drill-1": "srv-drill-1",
    "raw-ai-1": "srv-ai-1",
  });
  assert.equal(
    extractAttemptIdFromHref("/courses/pharmacokinetics?view=review&attempt=raw-premade-1&question=pk-v1-q1"),
    "raw-premade-1",
  );
  assert.equal(
    extractAttemptIdFromHref("/courses/pharmacokinetics?attempt=raw-drill-1#q2"),
    "raw-drill-1",
  );
  assert.equal(extractAttemptIdFromHref("/courses/pharmacokinetics?view=study"), null);
  assert.equal(extractAttemptIdFromHref(undefined), null);

  assert.equal(
    remapAttemptHref("/courses/pharmacokinetics?view=review&attempt=raw-premade-1&question=pk-v1-q1", idMap),
    "/courses/pharmacokinetics?view=review&attempt=srv-premade-1&question=pk-v1-q1",
    "rewrites premade attempt query parameter while preserving other parameters",
  );
  assert.equal(
    remapAttemptHref("/courses/pharmacokinetics?attempt=raw-drill-1&view=review#q2", idMap),
    "/courses/pharmacokinetics?attempt=srv-drill-1&view=review#q2",
    "rewrites leading drill attempt query parameter while preserving hash",
  );
  assert.equal(
    remapAttemptHref("/courses/pharmacokinetics?view=review&attempt=raw-ai-1&question=custom-1", idMap),
    "/courses/pharmacokinetics?view=review&attempt=srv-ai-1&question=custom-1",
    "rewrites AI exam attempt query parameter",
  );
  assert.equal(
    remapAttemptHref("/courses/pharmacokinetics?view=study&tab=notes", idMap),
    "/courses/pharmacokinetics?view=study&tab=notes",
    "leaves href without attempt= parameter untouched",
  );
  assert.equal(
    remapAttemptHref("/courses/pharmacokinetics?view=review&attempt=unmapped-id&question=q1", idMap),
    "/courses/pharmacokinetics?view=review&attempt=unmapped-id&question=q1",
    "leaves href with non-matching attempt= parameter untouched",
  );

  const chat = {
    id: "chat-1",
    messages: [
      { id: "m1", explanation: { attemptId: "raw-premade-1", qid: "q1" } },
      { id: "m2", explanation: { attemptId: "raw-ai-1", qid: "q2" } },
      { id: "m3" },
    ],
  };
  assert.deepEqual(extractTutorChatAttemptIds(chat), ["raw-premade-1", "raw-ai-1"]);
  const remappedChat = remapGuestTutorChat(chat, idMap);
  assert.equal(remappedChat.messages[0]?.explanation?.attemptId, "srv-premade-1");
  assert.equal(remappedChat.messages[1]?.explanation?.attemptId, "srv-ai-1");
  assert.equal(remappedChat.messages[2]?.explanation, undefined);

  // GuestMerge ordering: premade, drill, AI, and retry imports must precede importStudy and importChatBatch.
  const premadeIdx = guestMergeSrc.indexOf('importBatch("/api/guest/import"');
  const drillIdx = guestMergeSrc.indexOf('importBatch("/api/guest/import-drill"');
  const aiIdx = guestMergeSrc.indexOf('"/api/guest/import-exam"');
  const retryIdx = guestMergeSrc.indexOf("planRetryDrillWaves(");
  const studyIdx = guestMergeSrc.indexOf("await importStudy(");
  const chatIdx = guestMergeSrc.indexOf("await importChatBatch(");
  assert.ok(premadeIdx > 0 && drillIdx > premadeIdx && aiIdx > drillIdx && retryIdx > aiIdx, "attempt imports must run in order");
  assert.ok(studyIdx > retryIdx, "importStudy must run after all attempt imports");
  assert.ok(chatIdx > studyIdx, "importChatBatch must run after attempt imports");
  assert.ok(guestMergeSrc.includes("deferAttemptIds: failedAttemptIds"), "GuestMerge must defer study items referencing failed attempts");
}

console.log("Guest merge error classification, retryable 409, timer retry, TTL fingerprint, draft expiration, retry backoff, presence probe, merge event, tutor sync, and inline banner checks passed.");
