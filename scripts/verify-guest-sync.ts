import assert from "node:assert/strict";
import {
  classifyHttpStatus,
  classifySyncError,
  formatImportedSummary,
  formatUnimportableWarning,
  GuestSyncError,
  shouldPersistSyncBlock,
} from "../lib/finals/guest-sync";
import {
  clearPendingGuestTutorSync,
  hasPendingGuestTutorSync,
  noteGuestTutorActivity,
  syncGuestTutor,
} from "../components/chat/tutorSync";

// 1. HTTP status classification
for (const status of [401, 403, 408, 429, 500, 502, 503, 504]) {
  assert.equal(classifyHttpStatus(status), "transient", `HTTP ${status} should be transient`);
  assert.equal(shouldPersistSyncBlock(classifyHttpStatus(status)), false, `HTTP ${status} must not persist retry block`);
}
for (const status of [400, 404, 409, 413, 415, 422]) {
  assert.equal(classifyHttpStatus(status), "permanent", `HTTP ${status} should be permanent`);
  assert.equal(shouldPersistSyncBlock(classifyHttpStatus(status)), true, `HTTP ${status} must persist retry block`);
}

// 2. Caught error classification
assert.equal(classifySyncError(new TypeError("Failed to fetch")), "transient", "network drop is transient");
assert.equal(classifySyncError(new DOMException("Aborted", "AbortError")), "transient", "timeout abort is transient");
assert.equal(classifySyncError(new GuestSyncError("transient", "Temporary outage", 503)), "transient");
assert.equal(classifySyncError(new GuestSyncError("permanent", "Validation failed", 400)), "permanent");

// 3. Tutor sync pending check and error classification
const storage = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
  },
});

const originalFetch = globalThis.fetch;
try {
  assert.equal(hasPendingGuestTutorSync(), false, "no pending tutor sync initially");
  assert.equal(await syncGuestTutor(), false, "syncGuestTutor returns false when nothing is pending");

  noteGuestTutorActivity();
  assert.equal(hasPendingGuestTutorSync(), true, "pending tutor sync detected synchronously");

  // Transient 503 failure
  globalThis.fetch = (async () => new Response(null, { status: 503 })) as typeof fetch;
  await assert.rejects(
    () => syncGuestTutor(),
    (error: unknown) => error instanceof GuestSyncError && error.kind === "transient" && error.status === 503,
    "HTTP 503 tutor sync throws transient GuestSyncError",
  );
  assert.equal(hasPendingGuestTutorSync(), true, "marker remains after transient failure");

  // Permanent 400 failure
  globalThis.fetch = (async () => new Response(null, { status: 400 })) as typeof fetch;
  await assert.rejects(
    () => syncGuestTutor(),
    (error: unknown) => error instanceof GuestSyncError && error.kind === "permanent" && error.status === 400,
    "HTTP 400 tutor sync throws permanent GuestSyncError",
  );
  assert.equal(hasPendingGuestTutorSync(), true, "marker remains after permanent failure");

  // Recovery on 204
  globalThis.fetch = (async () => new Response(null, { status: 204 })) as typeof fetch;
  assert.equal(await syncGuestTutor(), true, "successful tutor sync returns true");
  assert.equal(hasPendingGuestTutorSync(), false, "marker is cleared after confirmed tutor sync");

  // Cleanup helper
  noteGuestTutorActivity();
  assert.equal(hasPendingGuestTutorSync(), true);
  clearPendingGuestTutorSync();
  assert.equal(hasPendingGuestTutorSync(), false, "clearPendingGuestTutorSync removes marker");
} finally {
  globalThis.fetch = originalFetch;
}

// 4. Plain-language copy checks
const summary = formatImportedSummary({
  attempts: 2,
  aiDrafts: 1,
  chats: 0,
  aiArtifacts: 0,
  tutorSynced: true,
});
assert.equal(summary, "Moved 2 practice attempts, 1 AI exam draft, and your Tutor chats from this device to your account.");

const warning = formatUnimportableWarning(1, 2);
assert.ok(warning.includes("1 saved practice attempt"), "warning names unimportable attempts plainly");
assert.ok(warning.includes("2 unfinished AI exam builds"), "warning names expired AI builds plainly");
assert.ok(warning.includes("Export a backup") && warning.includes("remove device data"), "warning gives exact next actions");

for (const copy of [summary, warning]) {
  assert.ok(!/guest record|import service|unreadable response|local-only guest|browser guest/i.test(copy), `no backend jargon in: ${copy}`);
  assert.ok(!copy.includes("!"), `no exclamation marks in: ${copy}`);
}

console.log("Guest sync error classification, Tutor sync, and copy checks passed.");
