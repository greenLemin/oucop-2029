import assert from "node:assert/strict";
import {
  BLOCKED_STORAGE_KEY,
  BLOCKED_TTL_MS,
  classifyHttpStatus,
  classifyMergeError,
  clearBlockedFingerprint,
  computeMergeFingerprint,
  computeRetryCooldownMs,
  isGuestDraftContinuationExpired,
  isPermanentHttpStatus,
  isTransientHttpStatus,
  PermanentMergeError,
  postMergeJson,
  readBlockedFingerprint,
  writeBlockedFingerprint,
} from "../lib/finals/guest-merge";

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

// 7. Inline recovery banner and retry-lifecycle invariants
const fs = await import("node:fs");
const path = await import("node:path");
const guestMergeSrc = fs.readFileSync(path.join(process.cwd(), "components/finals/GuestMerge.tsx"), "utf8");
const tutorSyncSrc = fs.readFileSync(path.join(process.cwd(), "components/chat/tutorSync.ts"), "utf8");

assert.ok(!/<details[\s>]/i.test(guestMergeSrc), "GuestMerge must not hide recovery controls inside <details>");
assert.ok(!/<summary[\s>]/i.test(guestMergeSrc), "GuestMerge must not use a <summary> disclosure toggle");
assert.ok(guestMergeSrc.includes('role="alert"'), "GuestMerge must render an inline role=\"alert\" banner");
assert.ok(guestMergeSrc.includes("Retry import"), "GuestMerge must expose Retry import");
assert.ok(guestMergeSrc.includes("Export backup"), "GuestMerge must expose Export backup");
assert.ok(guestMergeSrc.includes("Remove browser guest data"), "GuestMerge must expose Remove browser guest data");

const catchStart = guestMergeSrc.lastIndexOf("} catch (cause) {");
const finallyStart = guestMergeSrc.indexOf("} finally {", catchStart);
assert.ok(catchStart !== -1 && finallyStart > catchStart, "GuestMerge must have a catch/finally block in run()");
const catchBlock = guestMergeSrc.slice(catchStart, finallyStart);
assert.ok(!catchBlock.includes("writeBlockedFingerprint"), "GuestMerge must never persist blockedKey inside the transient catch block");

assert.ok(!/reload/i.test(tutorSyncSrc), "tutorSync must not instruct students to reload on failure");

console.log("Guest merge error classification, TTL fingerprint, draft expiration, retry backoff, and inline banner checks passed.");
