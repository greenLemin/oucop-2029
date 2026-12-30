import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CLIENT_STORAGE_REGISTRY,
  chatDraftStorageKey,
  chatQuizStorageKey,
  chatUploadStorageKey,
  classifyStorageKey,
  clearAccountContinuityStorage,
  examHighlightsStorageKey,
  examScratchpadStorageKey,
  examStruckStorageKey,
  guestMergeBlockedKey,
  isAccountContinuityKey,
  normalizeStorageScope,
  tutorSyncCheckedKey,
} from "../lib/client-storage";
import {
  BLOCKED_STORAGE_KEY,
  GUEST_DATA_MARKER_KEY,
  mightHaveLocalGuestData,
  readBlockedFingerprint,
  writeBlockedFingerprint,
} from "../lib/finals/guest-merge";
import {
  clearGuestTutorMarker,
  hasGuestTutorMarker,
  noteGuestTutorActivity,
  syncGuestTutor,
} from "../components/chat/tutorSync";
import {
  readHighlightStorage,
  writeHighlightStorage,
} from "../lib/finals/stem-highlights";
import { clearGuestSessionCookie } from "../lib/finals/guest-ai";
import { themeStorageKey } from "../components/finals/theme-preference";
import { EXAM_SHORTCUTS_STORAGE_KEY } from "../lib/finals/exam-shortcuts";
import { COURSE_VIEW_KEY } from "../lib/finals/course-view";

const rootDir = fileURLToPath(new URL("..", import.meta.url));

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    key: (index: number) => [...map.keys()][index] ?? null,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
    clear: () => {
      map.clear();
    },
    keys: () => [...map.keys()],
  };
}

const STUDENT_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const STUDENT_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

// 1. Registry classification covers account continuity, guest state, and device UI preferences.
assert.ok(CLIENT_STORAGE_REGISTRY.length >= 16, "registry must classify all storage keys");
assert.equal(normalizeStorageScope(STUDENT_A), STUDENT_A);
assert.equal(normalizeStorageScope(undefined), "guest");
assert.equal(normalizeStorageScope(null), "guest");
assert.equal(normalizeStorageScope("   "), "guest");

assert.equal(classifyStorageKey("sessionStorage", chatDraftStorageKey("pk", STUDENT_A)), "account_continuity");
assert.equal(classifyStorageKey("sessionStorage", "p2.chat.drafts.pk"), "account_continuity");
assert.equal(classifyStorageKey("localStorage", guestMergeBlockedKey(STUDENT_A)), "account_continuity");
assert.equal(classifyStorageKey("localStorage", BLOCKED_STORAGE_KEY), "account_continuity");
assert.equal(classifyStorageKey("sessionStorage", tutorSyncCheckedKey(STUDENT_A)), "account_continuity");
assert.equal(classifyStorageKey("sessionStorage", "p2-tutor-sync-checked"), "account_continuity");
assert.equal(classifyStorageKey("localStorage", chatQuizStorageKey("thread-1", STUDENT_A)), "account_continuity");
assert.equal(classifyStorageKey("localStorage", "p2.quiz.thread-1"), "account_continuity");
assert.equal(
  classifyStorageKey("localStorage", chatUploadStorageKey("thread-1", { name: "notes.pdf", size: 9_000_000, lastModified: 1 }, STUDENT_A)),
  "account_continuity",
);
assert.equal(classifyStorageKey("localStorage", 'p2-chat-upload:["thread-1","notes.pdf",9000000,1]'), "account_continuity");
assert.equal(classifyStorageKey("sessionStorage", examStruckStorageKey("att-1", STUDENT_A)), "account_continuity");
assert.equal(classifyStorageKey("sessionStorage", "exam-struck:att-1"), "account_continuity");
assert.equal(classifyStorageKey("sessionStorage", examScratchpadStorageKey("att-1", STUDENT_A)), "account_continuity");
assert.equal(classifyStorageKey("sessionStorage", "exam-scratchpad:att-1"), "account_continuity");
assert.equal(classifyStorageKey("sessionStorage", examHighlightsStorageKey("att-1", STUDENT_A)), "account_continuity");
assert.equal(classifyStorageKey("sessionStorage", "exam-highlights:att-1"), "account_continuity");

assert.equal(classifyStorageKey("localStorage", GUEST_DATA_MARKER_KEY), "guest_state");
assert.equal(classifyStorageKey("localStorage", "p2-tutor-sync"), "guest_state");

assert.equal(classifyStorageKey("localStorage", themeStorageKey), "device_ui_preference");
assert.equal(classifyStorageKey("localStorage", EXAM_SHORTCUTS_STORAGE_KEY), "device_ui_preference");
assert.equal(classifyStorageKey("localStorage", "p2-finals-exam-timer-hidden"), "device_ui_preference");
assert.equal(classifyStorageKey("localStorage", COURSE_VIEW_KEY), "device_ui_preference");
assert.equal(classifyStorageKey("localStorage", "oucop-finals-review-batch-size"), "device_ui_preference");
assert.equal(classifyStorageKey("sessionStorage", "oucop-finals-tab-id"), "device_ui_preference");

assert.equal(isAccountContinuityKey("localStorage", themeStorageKey), false);
assert.equal(isAccountContinuityKey("localStorage", GUEST_DATA_MARKER_KEY), false);

// Every account-continuity registry entry must also be matched by isAccountContinuityKey,
// otherwise explicit sign-out leaves that key behind for the next account on this browser.
for (const entry of CLIENT_STORAGE_REGISTRY) {
  if (entry.category !== "account_continuity") continue;
  const probe = entry.match === "exact" ? entry.key : `${entry.key}probe`;
  assert.equal(
    isAccountContinuityKey(entry.area, probe),
    true,
    `account_continuity registry entry "${entry.id}" must be matched by isAccountContinuityKey`,
  );
}

// 2. Expired-session isolation (no explicit sign-out click): Student B's namespace cannot read Student A's data.
{
  const local = createMemoryStorage();
  const session = createMemoryStorage();
  const now = 1_700_000_000_000;

  // Student A writes drafts, quiz answers, upload IDs, exam notes, highlights, strikethroughs, and a 24h merge block
  session.setItem(chatDraftStorageKey("pk", STUDENT_A), JSON.stringify({ new: { text: "Student A secret draft" } }));
  session.setItem(chatDraftStorageKey(undefined, STUDENT_A), JSON.stringify({ new: { text: "Student A standalone draft" } }));
  local.setItem(chatQuizStorageKey("thread-1", STUDENT_A), JSON.stringify({ q1: "A" }));
  local.setItem(
    chatUploadStorageKey("thread-1", { name: "lecture.mp4", size: 20_000_000, lastModified: 100 }, STUDENT_A),
    "att-upload-a",
  );
  session.setItem(examStruckStorageKey("att-1", STUDENT_A), JSON.stringify({ q1: ["B"] }));
  session.setItem(examScratchpadStorageKey("att-1", STUDENT_A), JSON.stringify({ q1: "Student A calculation" }));
  writeHighlightStorage("att-1", { q1: { "p:0": [{ start: 0, end: 5 }] } }, session, STUDENT_A);
  writeBlockedFingerprint("fp-student-a", local, now, STUDENT_A);

  // Student A's session expires without clicking sign-out; Student B signs in
  assert.equal(session.getItem(chatDraftStorageKey("pk", STUDENT_B)), null, "Student B must not read Student A course draft");
  assert.equal(session.getItem(chatDraftStorageKey(undefined, STUDENT_B)), null, "Student B must not read Student A standalone draft");
  assert.equal(local.getItem(chatQuizStorageKey("thread-1", STUDENT_B)), null, "Student B must not read Student A quiz answers");
  assert.equal(
    local.getItem(chatUploadStorageKey("thread-1", { name: "lecture.mp4", size: 20_000_000, lastModified: 100 }, STUDENT_B)),
    null,
    "Student B must not read Student A multipart upload ID",
  );
  assert.equal(session.getItem(examStruckStorageKey("att-1", STUDENT_B)), null, "Student B must not read Student A strikethroughs");
  assert.equal(session.getItem(examScratchpadStorageKey("att-1", STUDENT_B)), null, "Student B must not read Student A scratchpad");
  assert.deepEqual(
    readHighlightStorage("att-1", session, STUDENT_B),
    {},
    "Student B must not read Student A stem highlights",
  );
  assert.equal(
    readBlockedFingerprint(local, now + 1_000, STUDENT_B),
    null,
    "Student A 24h merge block must not block Student B",
  );
  assert.equal(
    readBlockedFingerprint(local, now + 1_000, STUDENT_A),
    "fp-student-a",
    "Student A's own merge block remains isolated to Student A",
  );

  // mightHaveLocalGuestData honors per-user blocked fingerprint
  assert.equal(
    await mightHaveLocalGuestData({ storage: local, now: now + 1_000, userId: STUDENT_B, indexedDB: null }),
    false,
    "Student A merge block must not trigger guest probe for Student B",
  );
  assert.equal(
    await mightHaveLocalGuestData({ storage: local, now: now + 1_000, userId: STUDENT_A, indexedDB: null }),
    true,
    "Student A merge block triggers guest probe for Student A",
  );
}

// 3. Explicit sign-out clears all current scoped + legacy unscoped continuity keys,
//    while preserving device UI preferences and unimported guest markers.
{
  const local = createMemoryStorage();
  const session = createMemoryStorage();

  // Scoped continuity keys for Student A and guest
  session.setItem(chatDraftStorageKey("pk", STUDENT_A), '{"new":{"text":"secret"}}');
  session.setItem(chatDraftStorageKey("pk", undefined), '{"new":{"text":"guest draft"}}');
  local.setItem(guestMergeBlockedKey(STUDENT_A), '{"fingerprint":"fp","blockedAt":123}');
  session.setItem(tutorSyncCheckedKey(STUDENT_A), "1");
  local.setItem(chatQuizStorageKey("t1", STUDENT_A), '{"q1":"A"}');
  local.setItem(chatUploadStorageKey("t1", { name: "a.pdf", size: 10_000_000, lastModified: 1 }, STUDENT_A), "u1");
  session.setItem(examStruckStorageKey("att-1", STUDENT_A), '{"q1":["A"]}');
  session.setItem(examScratchpadStorageKey("att-1", STUDENT_A), '{"q1":"note"}');
  session.setItem(examHighlightsStorageKey("att-1", STUDENT_A), '{"q1":{"p:0":[{"start":0,"end":3}]}}');

  // Legacy unscoped continuity keys from older sessions
  session.setItem("p2.chat.drafts.standalone", '{"new":{"text":"legacy"}}');
  local.setItem(BLOCKED_STORAGE_KEY, '{"fingerprint":"legacy","blockedAt":123}');
  session.setItem("p2-tutor-sync-checked", "1");
  local.setItem("p2.quiz.legacy-thread", '{"q1":"B"}');
  local.setItem('p2-chat-upload:["legacy","a.pdf",10000000,1]', "u-legacy");
  session.setItem("exam-struck:legacy-att", '{"q1":["C"]}');
  session.setItem("exam-scratchpad:legacy-att", '{"q1":"legacy note"}');
  session.setItem("exam-highlights:legacy-att", '{"q1":{"p:0":[{"start":0,"end":2}]}}');

  // Guest state markers (must be preserved on sign-out)
  local.setItem(GUEST_DATA_MARKER_KEY, "1");
  local.setItem("p2-tutor-sync", "pending");

  // Device UI preferences (must be preserved on sign-out)
  local.setItem(themeStorageKey, "dark");
  local.setItem(EXAM_SHORTCUTS_STORAGE_KEY, "off");
  local.setItem("p2-finals-exam-timer-hidden", "hidden");
  local.setItem(COURSE_VIEW_KEY, "list");
  local.setItem("oucop-finals-review-batch-size", "15");
  session.setItem("oucop-finals-tab-id", "tab-uuid-123");

  const result = clearAccountContinuityStorage({ localStorage: local, sessionStorage: session });
  assert.equal(result.removedLocal.length, 6, "all 6 scoped + legacy localStorage continuity keys removed");
  assert.equal(result.removedSession.length, 11, "all 11 scoped + legacy sessionStorage continuity keys removed");

  // Verify zero continuity keys remain
  for (const key of local.keys()) {
    assert.equal(isAccountContinuityKey("localStorage", key), false, `unexpected remaining local key: ${key}`);
  }
  for (const key of session.keys()) {
    assert.equal(isAccountContinuityKey("sessionStorage", key), false, `unexpected remaining session key: ${key}`);
  }

  // Verify guest state markers remain intact
  assert.equal(local.getItem(GUEST_DATA_MARKER_KEY), "1", "guest data marker preserved on sign-out");
  assert.equal(local.getItem("p2-tutor-sync"), "pending", "guest tutor sync marker preserved on sign-out");

  // Verify all device UI preferences remain intact
  assert.equal(local.getItem(themeStorageKey), "dark", "appearance theme preserved on sign-out");
  assert.equal(local.getItem(EXAM_SHORTCUTS_STORAGE_KEY), "off", "exam shortcuts preference preserved on sign-out");
  assert.equal(local.getItem("p2-finals-exam-timer-hidden"), "hidden", "exam timer visibility preserved on sign-out");
  assert.equal(local.getItem(COURSE_VIEW_KEY), "list", "bookshelf view preserved on sign-out");
  assert.equal(local.getItem("oucop-finals-review-batch-size"), "15", "review batch size preserved on sign-out");
  assert.equal(session.getItem("oucop-finals-tab-id"), "tab-uuid-123", "tab ID preserved on sign-out");
}

// 4. Storage errors during sign-out cleanup are swallowed safely (sign-out must never fail).
{
  const brokenStorage = {
    get length(): number {
      throw new Error("SecurityError: storage blocked");
    },
    key: () => {
      throw new Error("SecurityError: storage blocked");
    },
    removeItem: () => {
      throw new Error("QuotaExceededError");
    },
  };
  assert.doesNotThrow(() => {
    const res = clearAccountContinuityStorage({
      localStorage: brokenStorage,
      sessionStorage: brokenStorage,
    });
    assert.deepEqual(res, { removedLocal: [], removedSession: [] });
  });
}

// 5. Two-student tutorSync isolation: Student A's session check & in-memory state do not skip Student B's import.
{
  const prevFetch = globalThis.fetch;
  const prevLocal = globalThis.localStorage;
  const prevSession = globalThis.sessionStorage;
  const localMem = createMemoryStorage();
  const sessionMem = createMemoryStorage();
  let fetchCalls = 0;

  Object.defineProperty(globalThis, "localStorage", { value: localMem, configurable: true, writable: true });
  Object.defineProperty(globalThis, "sessionStorage", { value: sessionMem, configurable: true, writable: true });

  try {
    clearGuestTutorMarker(STUDENT_A);
    clearGuestTutorMarker(STUDENT_B);

    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ status: "empty", threads: 0, skills: 0, imported: 0 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    // Student A syncs and marks Student A's session checked
    const resA1 = await syncGuestTutor({ userId: STUDENT_A });
    assert.equal(resA1.status, "empty");
    assert.equal(fetchCalls, 1);
    assert.equal(sessionMem.getItem(tutorSyncCheckedKey(STUDENT_A)), "1");

    // Second call for Student A skips without fetching
    const resA2 = await syncGuestTutor({ userId: STUDENT_A });
    assert.equal(resA2.status, "skipped");
    assert.equal(fetchCalls, 1);

    // Student B signs in on the same tab (even without clicking sign-out!):
    // in-memory checked state must reset for Student B and run the import check.
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ status: "imported", threads: 2, skills: 1, imported: 3 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const resB1 = await syncGuestTutor({ userId: STUDENT_B });
    assert.equal(resB1.status, "imported", "Student B must run tutor import despite Student A being checked");
    assert.equal(resB1.threads, 2);
    assert.equal(fetchCalls, 2);
    assert.equal(sessionMem.getItem(tutorSyncCheckedKey(STUDENT_B)), "1");

    // noteGuestTutorActivity clears scoped checked keys so the next signed-in user imports
    noteGuestTutorActivity();
    assert.equal(hasGuestTutorMarker(), true);
    assert.equal(sessionMem.getItem(tutorSyncCheckedKey(STUDENT_A)), null);
    assert.equal(sessionMem.getItem(tutorSyncCheckedKey(STUDENT_B)), null);
  } finally {
    clearGuestTutorMarker(STUDENT_A);
    clearGuestTutorMarker(STUDENT_B);
    globalThis.fetch = prevFetch;
    Object.defineProperty(globalThis, "localStorage", { value: prevLocal, configurable: true, writable: true });
    Object.defineProperty(globalThis, "sessionStorage", { value: prevSession, configurable: true, writable: true });
  }
}

// 6. Guest cookie expiry helper matches p2_finals_guest path and security attributes.
{
  const header = clearGuestSessionCookie();
  assert.ok(header.startsWith("p2_finals_guest=;"));
  assert.ok(header.includes("Path=/api/finals/"));
  assert.ok(header.includes("Max-Age=0"));
  assert.ok(header.includes("HttpOnly"));
  assert.ok(header.includes("Secure"));
  assert.ok(header.includes("SameSite=Strict"));
}

// 7. Static wiring verification across Shell, Worker, and server pages.
{
  const shellSrc = readFileSync(path.join(rootDir, "components/finals/Shell.tsx"), "utf8");
  const workerSrc = readFileSync(path.join(rootDir, "worker/index.ts"), "utf8");
  const homeSrc = readFileSync(path.join(rootDir, "app/page.tsx"), "utf8");
  const chatPageSrc = readFileSync(path.join(rootDir, "app/chat/page.tsx"), "utf8");
  const coursePageSrc = readFileSync(path.join(rootDir, "app/courses/[course]/page.tsx"), "utf8");

  assert.match(shellSrc, /clearAccountContinuityStorage\(\)/, "Shell sign-out form must call clearAccountContinuityStorage()");
  assert.match(shellSrc, /onSubmit=\{/, "Shell sign-out form must attach an onSubmit handler");
  assert.doesNotMatch(shellSrc, /preventDefault\(\)/, "Shell sign-out form must keep standard HTML POST submission");
  assert.match(workerSrc, /clearGuestSessionCookie\(\)/, "worker POST /signout must expire p2_finals_guest");
  assert.match(homeSrc, /<GuestMerge userId=\{user\.userId\} \/>/, "app/page.tsx must pass userId to GuestMerge");
  assert.match(chatPageSrc, /userId=\{user\?\.userId\}/, "app/chat/page.tsx must pass userId to ChatDesk");
  assert.match(coursePageSrc, /<GuestMerge userId=\{user\.userId\} \/>/, "course page must pass userId to GuestMerge");
  assert.match(coursePageSrc, /userId=\{user\?\.userId\}/, "course page must pass userId to ChatDesk");
  assert.match(coursePageSrc, /userId=\{user\.userId\}/, "course page must pass userId to CourseWorkspace");
}

console.log("Client storage isolation and sign-out cleanup checks passed.");
