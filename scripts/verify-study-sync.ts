import assert from "node:assert/strict";
import fs, { readFileSync } from "node:fs";
import path from "node:path";
import {
  applyStudyPatchQueue,
  hasUploadedConfidence,
  importStudy,
  isStudyRetryableError,
  mergeStudyPlan,
  pushPendingStudyCourse,
  remapGuestStudyHrefs,
  syncStudyCourse,
  type StudyItemPatch,
} from "../components/finals/useStudy";
import {
  findMistakeNote,
  hasMistakeNoteContent,
  listMistakeNotes,
  mistakeNoteId,
  parseMistakeNoteId,
} from "../lib/finals/mistake-notes";
import { mergeReviewItemsWithLocalConfidence } from "../lib/finals/review-local";
import type { StudyItem } from "../lib/finals/study-items";
import {
  DEFAULT_CARD_EASE,
  MIN_CARD_EASE,
  previewCardIntervals,
  scheduleSm2Card,
} from "../lib/finals/study-plan";
import { clampReviewBatchSize } from "../lib/finals/review-batch";

type StoredEntry = {
  key: string;
  owner: string;
  course: string;
  item: StudyItem;
  pending: boolean;
};

const GUEST_CONFLICT_ERROR =
  "A guest study item conflicted with a newer saved copy. Its local copy remains in this browser.";

function entryKey(owner: string, course: string, id: string): string {
  return JSON.stringify([owner, course, id]);
}

function createFakeStudyIndexedDB(options?: {
  onDelete?: (key: string) => void;
}) {
  const rows = new Map<string, StoredEntry>();
  const indexes = new Map<string, string[]>();
  let storeCreated = false;
  let openCount = 0;
  const deletedKeys: string[] = [];

  function makeRequest<T>(executor: () => T) {
    const req: {
      result?: T;
      error?: unknown;
      onsuccess?: (() => void) | null;
      onerror?: (() => void) | null;
    } = {};
    queueMicrotask(() => {
      try {
        req.result = executor();
        req.onsuccess?.();
      } catch (err) {
        req.error = err;
        req.onerror?.();
      }
    });
    return req;
  }

  const fakeIndexedDB = {
    open(name: string, version?: number) {
      openCount++;
      assert.equal(name, "finals-study-v1");
      assert.equal(version, 1);
      const openReq: {
        result?: unknown;
        error?: unknown;
        onupgradeneeded?: (() => void) | null;
        onsuccess?: (() => void) | null;
        onerror?: (() => void) | null;
      } = {};
      const db = {
        objectStoreNames: {
          contains: (storeName: string) => storeName === "items" && storeCreated,
        },
        createObjectStore(storeName: string) {
          assert.equal(storeName, "items");
          storeCreated = true;
          return {
            createIndex(indexName: string, keyPath: string[]) {
              indexes.set(indexName, keyPath);
            },
          };
        },
        transaction(storeName: string) {
          assert.equal(storeName, "items");
          const tx: {
            error?: unknown;
            oncomplete?: (() => void) | null;
            onerror?: (() => void) | null;
            onabort?: (() => void) | null;
            objectStore: (storeName: string) => unknown;
          } = {
            objectStore(storeName: string) {
              assert.equal(storeName, "items");
              return {
                getAll() {
                  return makeRequest(() =>
                    [...rows.values()].map((entry) => structuredClone(entry)),
                  );
                },
                get(key: string) {
                  return makeRequest(() => {
                    const found = rows.get(key);
                    return found ? structuredClone(found) : undefined;
                  });
                },
                put(entry: StoredEntry) {
                  return makeRequest(() => {
                    rows.set(entry.key, structuredClone(entry));
                    return entry.key;
                  });
                },
                delete(key: string) {
                  return makeRequest(() => {
                    deletedKeys.push(key);
                    options?.onDelete?.(key);
                    rows.delete(key);
                    return undefined;
                  });
                },
                index(indexName: string) {
                  assert.equal(indexName, "scope");
                  assert.deepEqual(indexes.get(indexName), ["owner", "course"]);
                  return {
                    getAll(query: [string, string]) {
                      return makeRequest(() =>
                        [...rows.values()]
                          .filter(
                            (entry) =>
                              entry.owner === query[0] &&
                              entry.course === query[1],
                          )
                          .map((entry) => structuredClone(entry)),
                      );
                    },
                  };
                },
              };
            },
          };
          // Complete after request microtasks (including chained requests in onsuccess) settle.
          setTimeout(() => {
            tx.oncomplete?.();
          }, 0);
          return tx;
        },
        close() {},
      };

      queueMicrotask(() => {
        openReq.result = db;
        if (!storeCreated) {
          openReq.onupgradeneeded?.();
        }
        openReq.onsuccess?.();
      });

      return openReq;
    },
  };

  function seed(owner: string, course: string, item: StudyItem, pending: boolean) {
    const key = entryKey(owner, course, item.id);
    rows.set(key, {
      key,
      owner,
      course,
      item: structuredClone(item),
      pending,
    });
  }

  return {
    fakeIndexedDB,
    rows,
    deletedKeys,
    seed,
    getOpenCount: () => openCount,
    resetOpenCount: () => { openCount = 0; },
  };
}

type FixtureFactory = {
  label: string;
  id: string;
  makeItem: (variant: "remote" | "guest" | "localPending" | "matching", updatedAt: number) => StudyItem;
};

const course = "pharmacokinetics";
const account = "student-123";

const fixtures: FixtureFactory[] = [
  {
    label: "pdf-bookmark",
    id: "bookmark:l1-handout:p:34",
    makeItem(variant, updatedAt) {
      const href = "/api/finals/pharmacokinetics/file/l1-handout#page=34";
      if (variant === "remote") {
        return {
          id: "bookmark:l1-handout:p:34",
          kind: "bookmark",
          title: "Remote Warfarin Dosing",
          body: "",
          href,
          sources: [{ label: "Remote Warfarin Dosing · p. 34", href }],
          updatedAt,
          deleted: false,
        };
      }
      if (variant === "guest") {
        return {
          id: "bookmark:l1-handout:p:34",
          kind: "bookmark",
          title: "Guest Warfarin Dosing",
          body: "",
          href,
          sources: [{ label: "Guest Warfarin Dosing · p. 34", href }],
          updatedAt,
          deleted: false,
        };
      }
      if (variant === "localPending") {
        return {
          id: "bookmark:l1-handout:p:34",
          kind: "bookmark",
          title: "Local Warfarin Dosing",
          body: "",
          href,
          sources: [{ label: "Local Warfarin Dosing · p. 34", href }],
          updatedAt,
          deleted: false,
        };
      }
      return {
        deleted: false,
        updatedAt,
        sources: [{ href, label: "Local Warfarin Dosing · p. 34" }],
        href,
        body: "",
        title: "Local Warfarin Dosing",
        kind: "bookmark",
        id: "bookmark:l1-handout:p:34",
      };
    },
  },
  {
    label: "study-plan",
    id: "study-plan",
    makeItem(variant, updatedAt) {
      if (variant === "remote") {
        return {
          id: "study-plan",
          kind: "plan",
          title: "Study plan",
          body: "Remote baseline plan",
          minutes: 20,
          completed: ["L1-LO1:20:0"],
          examDate: "2026-05-10",
          updatedAt,
        };
      }
      if (variant === "guest") {
        return {
          id: "study-plan",
          kind: "plan",
          title: "Study plan",
          body: "Guest edited plan",
          minutes: 30,
          completed: ["L1-LO1:30:0"],
          examDate: "2026-05-11",
          updatedAt,
        };
      }
      if (variant === "localPending") {
        return {
          id: "study-plan",
          kind: "plan",
          title: "Study plan",
          body: "Account local pending plan",
          minutes: 45,
          completed: ["L1-LO1:45:0", "L1-LO1:45:1"],
          examDate: "2026-05-12",
          updatedAt,
        };
      }
      // Identical canonical content to localPending, but with different key insertion order & updatedAt.
      return {
        updatedAt,
        examDate: "2026-05-12",
        completed: ["L1-LO1:45:0", "L1-LO1:45:1"],
        minutes: 45,
        body: "Account local pending plan",
        title: "Study plan",
        kind: "plan",
        id: "study-plan",
      };
    },
  },
  {
    label: "mistake:${attemptId}:${questionId}",
    id: "mistake:att-42:pk-v1-q7",
    makeItem(variant, updatedAt) {
      if (variant === "remote") {
        return {
          id: "mistake:att-42:pk-v1-q7",
          kind: "note",
          title: "Clearance equation question",
          body: "Remote mistake note",
          category: "Recall gap",
          updatedAt,
        };
      }
      if (variant === "guest") {
        return {
          id: "mistake:att-42:pk-v1-q7",
          kind: "note",
          title: "Clearance equation question",
          body: "Guest mistake note about steady-state Css",
          category: "Math slip",
          updatedAt,
        };
      }
      if (variant === "localPending") {
        return {
          id: "mistake:att-42:pk-v1-q7",
          kind: "note",
          title: "Clearance equation question",
          body: "Signed-in local pending mistake note about Cl = F*D/AUC",
          category: "Concept gap",
          updatedAt,
        };
      }
      // Identical canonical content to localPending, different key order & updatedAt.
      return {
        updatedAt,
        category: "Concept gap",
        body: "Signed-in local pending mistake note about Cl = F*D/AUC",
        title: "Clearance equation question",
        kind: "note",
        id: "mistake:att-42:pk-v1-q7",
      };
    },
  },
  {
    label: "mistake:${questionId}",
    id: "mistake:pk-v1-q9",
    makeItem(variant, updatedAt) {
      if (variant === "remote") {
        return {
          id: "mistake:pk-v1-q9",
          kind: "note",
          title: "Vancomycin dosing interval question",
          body: "Remote canonical note",
          category: "Calculation",
          updatedAt,
        };
      }
      if (variant === "guest") {
        return {
          id: "mistake:pk-v1-q9",
          kind: "note",
          title: "Vancomycin dosing interval question",
          body: "Guest canonical note for CrCl 30-50 mL/min",
          category: "Calculation",
          updatedAt,
        };
      }
      if (variant === "localPending") {
        return {
          id: "mistake:pk-v1-q9",
          kind: "note",
          title: "Vancomycin dosing interval question",
          body: "Signed-in canonical note for q24h dosing",
          category: "Confused concepts",
          updatedAt,
        };
      }
      return {
        updatedAt,
        category: "Confused concepts",
        body: "Signed-in canonical note for q24h dosing",
        title: "Vancomycin dosing interval question",
        kind: "note",
        id: "mistake:pk-v1-q9",
      };
    },
  },
];

const originalIndexedDB = (globalThis as unknown as { indexedDB?: unknown }).indexedDB;
const originalFetch = globalThis.fetch;

async function withMockEnv(
  remoteItems: StudyItem[],
  run: (ctx: {
    db: ReturnType<typeof createFakeStudyIndexedDB>;
    posted: Array<{ account: string; items: StudyItem[] }>;
  }) => Promise<void>,
  savedValue = 1,
) {
  const db = createFakeStudyIndexedDB();
  const posted: Array<{ account: string; items: StudyItem[] }> = [];

  (globalThis as unknown as { indexedDB: unknown }).indexedDB = db.fakeIndexedDB;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (!init || !init.method || init.method === "GET") {
      return new Response(
        JSON.stringify({ account, items: remoteItems, next: "" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    assert.equal(init.method, "POST");
    const body = JSON.parse(String(init.body)) as { account: string; items: StudyItem[] };
    posted.push(body);
    return new Response(
      JSON.stringify({ saved: body.items.map(() => savedValue) }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    await run({ db, posted });
  } finally {
    (globalThis as unknown as { indexedDB?: unknown }).indexedDB = originalIndexedDB;
    globalThis.fetch = originalFetch;
  }
}

for (const fixture of fixtures) {
  // Case 1: remoteUpdatedAt < guest.updatedAt <= localPending.updatedAt, differing content
  // Verify both strict (<) and equal (===) timestamp boundaries.
  for (const guestTs of [200, 300]) {
    const remoteItem = fixture.makeItem("remote", 100);
    const guestItem = fixture.makeItem("guest", guestTs);
    const localPendingItem = fixture.makeItem("localPending", 300);

    await withMockEnv([remoteItem], async ({ db, posted }) => {
      db.seed(account, course, localPendingItem, true);
      db.seed("guest", course, guestItem, true);

      const removedCounts: number[] = [];
      const result = await importStudy((count) => removedCounts.push(count));

      assert.equal(posted.length, 1, `${fixture.label} (guestTs=${guestTs}): uploads account-local pending item`);
      assert.deepEqual(posted[0].items, [localPendingItem], `${fixture.label}: uploaded item is localPending`);
      assert.equal(result.imported, 0, `${fixture.label}: guest item not counted as imported`);
      assert.deepEqual(result.courses, [], `${fixture.label}: no courses reported when nothing imported`);
      assert.equal(result.conflicts, 1, `${fixture.label}: reports 1 conflict`);
      assert.equal(result.rejected, 1, `${fixture.label}: reports 1 rejected guest item`);
      assert.ok(result.errors.includes(GUEST_CONFLICT_ERROR), `${fixture.label}: includes guest conflict error`);
      assert.deepEqual(result.transientErrors, [], `${fixture.label}: no transient errors`);
      assert.deepEqual(removedCounts, [], `${fixture.label}: onGuestItemRemoved not called`);

      const remainingGuest = db.rows.get(entryKey("guest", course, fixture.id));
      assert.deepEqual(remainingGuest?.item, guestItem, `${fixture.label}: guest entry retained in IndexedDB`);
      const savedAccount = db.rows.get(entryKey(account, course, fixture.id));
      assert.deepEqual(savedAccount?.item, localPendingItem, `${fixture.label}: account entry updated`);
      assert.equal(savedAccount?.pending, false, `${fixture.label}: account entry marked synced`);
    });
  }

  // Case 2: remoteItem absent, guest.updatedAt <= localPending.updatedAt, differing content
  for (const guestTs of [200, 300]) {
    const guestItem = fixture.makeItem("guest", guestTs);
    const localPendingItem = fixture.makeItem("localPending", 300);

    await withMockEnv([], async ({ db, posted }) => {
      db.seed(account, course, localPendingItem, true);
      db.seed("guest", course, guestItem, true);

      const removedCounts: number[] = [];
      const result = await importStudy((count) => removedCounts.push(count));

      assert.equal(posted.length, 1, `${fixture.label} no-remote (guestTs=${guestTs}): uploads localPending`);
      assert.deepEqual(posted[0].items, [localPendingItem], `${fixture.label} no-remote: uploaded item is localPending`);
      assert.equal(result.imported, 0, `${fixture.label} no-remote: guest item not counted as imported`);
      assert.equal(result.conflicts, 1, `${fixture.label} no-remote: reports 1 conflict`);
      assert.equal(result.rejected, 1, `${fixture.label} no-remote: reports 1 rejected`);
      assert.ok(result.errors.includes(GUEST_CONFLICT_ERROR), `${fixture.label} no-remote: includes guest conflict error`);
      assert.deepEqual(removedCounts, [], `${fixture.label} no-remote: onGuestItemRemoved not called`);

      const remainingGuest = db.rows.get(entryKey("guest", course, fixture.id));
      assert.deepEqual(remainingGuest?.item, guestItem, `${fixture.label} no-remote: guest entry retained in IndexedDB`);
    });
  }

  // Case 3: guest.updatedAt <= localPending.updatedAt and canonicalStudyItem matches
  for (const guestTs of [200, 300]) {
    const remoteItem = fixture.makeItem("remote", 100);
    const guestItem = fixture.makeItem("matching", guestTs);
    const localPendingItem = fixture.makeItem("localPending", 300);

    await withMockEnv([remoteItem], async ({ db, posted }) => {
      db.seed(account, course, localPendingItem, true);
      db.seed("guest", course, guestItem, true);

      const removedCounts: number[] = [];
      const result = await importStudy((count) => removedCounts.push(count));

      assert.equal(posted.length, 1, `${fixture.label} matching (guestTs=${guestTs}): uploads localPending`);
      assert.deepEqual(posted[0].items, [localPendingItem], `${fixture.label} matching: uploaded item is localPending`);
      assert.equal(result.imported, 0, `${fixture.label} matching: not counted as guest import`);
      assert.equal(result.conflicts, 0, `${fixture.label} matching: zero conflicts`);
      assert.equal(result.rejected, 0, `${fixture.label} matching: zero rejected`);
      assert.deepEqual(result.errors, [], `${fixture.label} matching: zero errors`);
      assert.deepEqual(removedCounts, [1], `${fixture.label} matching: invokes onGuestItemRemoved(1) once`);

      const guestKey = entryKey("guest", course, fixture.id);
      assert.equal(db.rows.has(guestKey), false, `${fixture.label} matching: guest entry deleted from IndexedDB`);
      assert.equal(
        db.deletedKeys.filter((k) => k === guestKey).length,
        1,
        `${fixture.label} matching: deletes guest entry exactly once`,
      );
    });
  }

  // Case 4: guest.updatedAt > Math.max(remoteUpdatedAt, localPendingUpdatedAt) and uploads with saved === 1
  {
    const remoteItem = fixture.makeItem("remote", 100);
    const localPendingItem = fixture.makeItem("localPending", 200);
    const guestItem = fixture.makeItem("guest", 300);

    await withMockEnv([remoteItem], async ({ db, posted }) => {
      db.seed(account, course, localPendingItem, true);
      db.seed("guest", course, guestItem, true);

      const removedCounts: number[] = [];
      const result = await importStudy((count) => removedCounts.push(count));

      assert.equal(posted.length, 1, `${fixture.label} guest-wins: uploads guest item`);
      assert.deepEqual(posted[0].items, [guestItem], `${fixture.label} guest-wins: uploaded item is guest`);
      assert.equal(result.imported, 1, `${fixture.label} guest-wins: increments imported`);
      assert.deepEqual(result.courses, [course], `${fixture.label} guest-wins: reports imported course`);
      assert.equal(result.conflicts, 0, `${fixture.label} guest-wins: zero conflicts`);
      assert.equal(result.rejected, 0, `${fixture.label} guest-wins: zero rejected`);
      assert.deepEqual(result.errors, [], `${fixture.label} guest-wins: zero errors`);
      assert.deepEqual(removedCounts, [1], `${fixture.label} guest-wins: invokes onGuestItemRemoved(1) once`);

      const guestKey = entryKey("guest", course, fixture.id);
      assert.equal(db.rows.has(guestKey), false, `${fixture.label} guest-wins: guest entry deleted`);
      const savedAccount = db.rows.get(entryKey(account, course, fixture.id));
      assert.deepEqual(savedAccount?.item, guestItem, `${fixture.label} guest-wins: account entry updated to guest item`);
    });
  }

  // Case 5: equal timestamps for remote, localPending, and matching guest.
  // Local pending must not win a tie because it is not uploaded when remoteUpdatedAt === localPendingUpdatedAt.
  {
    const remoteItem = fixture.makeItem("remote", 300);
    const localPendingItem = fixture.makeItem("localPending", 300);
    const guestItem = fixture.makeItem("matching", 300);

    await withMockEnv([remoteItem], async ({ db, posted }) => {
      db.seed(account, course, localPendingItem, true);
      db.seed("guest", course, guestItem, true);

      const removedCounts: number[] = [];
      const result = await importStudy((count) => removedCounts.push(count));

      assert.equal(posted.length, 0, `${fixture.label} equal-ts: nothing uploaded on tie`);
      assert.equal(result.imported, 0, `${fixture.label} equal-ts: guest item not counted as imported`);
      assert.equal(result.conflicts, 1, `${fixture.label} equal-ts: reports 1 conflict`);
      assert.equal(result.rejected, 1, `${fixture.label} equal-ts: reports 1 rejected guest item`);
      assert.ok(result.errors.includes(GUEST_CONFLICT_ERROR), `${fixture.label} equal-ts: includes guest conflict error`);
      assert.deepEqual(result.transientErrors, [], `${fixture.label} equal-ts: no transient errors`);
      assert.deepEqual(removedCounts, [], `${fixture.label} equal-ts: onGuestItemRemoved not called`);

      const remainingGuest = db.rows.get(entryKey("guest", course, fixture.id));
      assert.deepEqual(remainingGuest?.item, guestItem, `${fixture.label} equal-ts: guest entry retained in IndexedDB`);
      const savedAccount = db.rows.get(entryKey(account, course, fixture.id));
      assert.deepEqual(savedAccount?.item, localPendingItem, `${fixture.label} equal-ts: local pending entry retained`);
      assert.equal(savedAccount?.pending, true, `${fixture.label} equal-ts: local pending entry remains pending`);
    });
  }

  // Regression check: remote wins (no localPending) with differing content still conflicts and retains guest
  {
    const remoteItem = fixture.makeItem("remote", 300);
    const guestItem = fixture.makeItem("guest", 200);

    await withMockEnv([remoteItem], async ({ db, posted }) => {
      db.seed("guest", course, guestItem, true);

      const removedCounts: number[] = [];
      const result = await importStudy((count) => removedCounts.push(count));

      assert.equal(posted.length, 0, `${fixture.label} remote-wins: nothing to upload`);
      assert.equal(result.imported, 0, `${fixture.label} remote-wins: zero imported`);
      assert.equal(result.conflicts, 1, `${fixture.label} remote-wins: reports 1 conflict`);
      assert.equal(result.rejected, 1, `${fixture.label} remote-wins: reports 1 rejected`);
      assert.ok(result.errors.includes(GUEST_CONFLICT_ERROR), `${fixture.label} remote-wins: includes conflict error`);
      assert.deepEqual(removedCounts, [], `${fixture.label} remote-wins: onGuestItemRemoved not called`);
      assert.deepEqual(
        db.rows.get(entryKey("guest", course, fixture.id))?.item,
        guestItem,
        `${fixture.label} remote-wins: guest entry retained`,
      );
    });
  }
}

// Guard check: concurrent guest edit during sync is never deleted by deleteGuestEntryIfUnchanged
{
  const fixture = fixtures[0];
  const guestInitial = fixture.makeItem("guest", 300);
  const guestConcurrentEdit = { ...guestInitial, body: "Edited mid-sync", updatedAt: 400 };
  const db = createFakeStudyIndexedDB();
  db.seed("guest", course, guestInitial, true);

  (globalThis as unknown as { indexedDB: unknown }).indexedDB = db.fakeIndexedDB;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (!init || !init.method || init.method === "GET") {
      return new Response(JSON.stringify({ account, items: [], next: "" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    // Simulate a concurrent guest edit arriving while POST is in flight.
    db.seed("guest", course, guestConcurrentEdit, true);
    return new Response(JSON.stringify({ saved: [1] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const removedCounts: number[] = [];
    const result = await importStudy((count) => removedCounts.push(count));
    assert.equal(result.imported, 1);
    assert.deepEqual(removedCounts, [], "concurrently edited guest entry is not removed");
    assert.deepEqual(
      db.rows.get(entryKey("guest", course, fixture.id))?.item,
      guestConcurrentEdit,
      "concurrently edited guest entry remains intact in IndexedDB",
    );
  } finally {
    (globalThis as unknown as { indexedDB?: unknown }).indexedDB = originalIndexedDB;
    globalThis.fetch = originalFetch;
  }
}

// Question-scoped mistake note lookup, legacy fallback, and deduplication checks.
{
  assert.equal(mistakeNoteId("pk-v1-q1"), "mistake:pk-v1-q1");
  assert.deepEqual(parseMistakeNoteId("mistake:pk-v1-q1"), {
    questionId: "pk-v1-q1",
    isLegacy: false,
    canonicalId: "mistake:pk-v1-q1",
  });
  assert.deepEqual(parseMistakeNoteId("mistake:att-1:pk-v1-q1"), {
    questionId: "pk-v1-q1",
    attemptId: "att-1",
    isLegacy: true,
    canonicalId: "mistake:pk-v1-q1",
  });
  assert.equal(parseMistakeNoteId("confidence:pk-v1-q1"), null);

  const items: StudyItem[] = [
    {
      id: "confidence:pk-v1-q1",
      kind: "note",
      title: "Unsure",
      body: "",
      confidence: 1,
      updatedAt: 900,
    },
    {
      id: "mistake:att-1:pk-v1-q1",
      kind: "note",
      title: "Q1 stem",
      body: "Older legacy note",
      category: "Knowledge gap",
      updatedAt: 100,
    },
    {
      id: "mistake:att-2:pk-v1-q1",
      kind: "note",
      title: "Q1 stem",
      body: "Newer legacy note",
      category: "Calculation",
      updatedAt: 250,
    },
    {
      id: "mistake:pk-v1-q1",
      kind: "note",
      title: "Q1 stem",
      body: "",
      category: "",
      updatedAt: 200,
    },
    {
      id: "mistake:att-3:pk-v1-q2",
      kind: "note",
      title: "Q2 stem",
      body: "Legacy Q2 note",
      category: "Confused concepts",
      updatedAt: 150,
    },
    {
      id: "mistake:pk-v1-q2",
      kind: "note",
      title: "Q2 stem",
      body: "Canonical Q2 note",
      category: "Misread question",
      updatedAt: 300,
    },
    {
      id: "mistake:pk-v1-q3",
      kind: "note",
      title: "Deleted Q3",
      body: "Should not appear",
      category: "Other",
      deleted: true,
      updatedAt: 500,
    },
  ];

  // Empty canonical note must never discard a newer legacy note with content.
  const q1 = findMistakeNote(items, "pk-v1-q1");
  assert.equal(q1.item?.id, "mistake:att-2:pk-v1-q1");
  assert.equal(q1.isLegacy, true);
  assert.equal(hasMistakeNoteContent(q1.item), true);
  assert.deepEqual(q1.legacyIds, ["mistake:att-2:pk-v1-q1", "mistake:att-1:pk-v1-q1"]);
  assert.deepEqual(q1.allIds, ["mistake:pk-v1-q1", "mistake:att-2:pk-v1-q1", "mistake:att-1:pk-v1-q1"]);

  // Populated canonical note wins over legacy note and still reports legacyIds for cleanup.
  const q2 = findMistakeNote(items, "pk-v1-q2");
  assert.equal(q2.item?.id, "mistake:pk-v1-q2");
  assert.equal(q2.isLegacy, false);
  assert.deepEqual(q2.legacyIds, ["mistake:att-3:pk-v1-q2"]);

  // listMistakeNotes deduplicates by questionId, excludes confidence & deleted items, and sorts newest first.
  const listed = listMistakeNotes(items);
  assert.deepEqual(
    listed.map((entry) => ({
      questionId: entry.questionId,
      id: entry.item.id,
      category: entry.item.category,
    })),
    [
      { questionId: "pk-v1-q2", id: "mistake:pk-v1-q2", category: "Misread question" },
      { questionId: "pk-v1-q1", id: "mistake:att-2:pk-v1-q1", category: "Calculation" },
    ],
  );
}

// ---------------------------------------------------------------------------
// Scenario 9: Guest study href remapping (premade, drill, AI) & deferral on failed attempt
// ---------------------------------------------------------------------------
{
  const idb = createFakeStudyIndexedDB();
  const prevIdb = globalThis.indexedDB;
  const prevFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "indexedDB", { value: idb.fakeIndexedDB, configurable: true, writable: true });

  const premadeRaw = "11111111-1111-4111-8111-111111111111";
  const premadeSrv = "11111111-1111-5111-8111-111111111111";
  const drillRaw = "22222222-2222-4222-8222-222222222222";
  const drillSrv = "22222222-2222-5222-8222-222222222222";
  const aiRaw = "33333333-3333-4333-8333-333333333333";
  const aiSrv = "33333333-3333-5333-8333-333333333333";
  const failedRaw = "44444444-4444-4444-8444-444444444444";

  const premadeNote: StudyItem = {
    id: "mistake:pk-v1-q1",
    kind: "note",
    title: "Premade Q1",
    body: "Missed clearance formula",
    category: "Calculation",
    href: `/courses/${course}?view=review&attempt=${premadeRaw}&question=pk-v1-q1`,
    updatedAt: 5_001,
  };
  const drillConfidence: StudyItem = {
    id: "confidence:pk-v1-q2",
    kind: "note",
    title: "Drill Q2",
    body: "Unsure",
    confidence: 1,
    href: `/courses/${course}?view=review&attempt=${drillRaw}&question=pk-v1-q2`,
    updatedAt: 5_002,
  };
  const aiNote: StudyItem = {
    id: "mistake:custom-q3",
    kind: "note",
    title: "AI Q3",
    body: "Review Vd",
    category: "Knowledge gap",
    href: `/courses/${course}?view=review&attempt=${aiRaw}&question=custom-q3`,
    updatedAt: 5_003,
  };
  const plainNote: StudyItem = {
    id: "note:plain",
    kind: "note",
    title: "Plain note",
    body: "No attempt query param",
    href: `/courses/${course}?view=study`,
    updatedAt: 5_004,
  };
  const deferredNote: StudyItem = {
    id: "mistake:pk-v1-q4",
    kind: "note",
    title: "Failed attempt Q4",
    body: "Keep locally for retry",
    category: "Other",
    href: `/courses/${course}?view=review&attempt=${failedRaw}&question=pk-v1-q4`,
    updatedAt: 5_005,
  };

  for (const item of [premadeNote, drillConfidence, aiNote, plainNote, deferredNote]) {
    idb.seed("guest", course, item, true);
  }

  const uploaded: StudyItem[] = [];
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    if (!init?.method || init.method === "GET") {
      return new Response(JSON.stringify({ account, items: [], next: "" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    const payload = JSON.parse(String(init.body)) as { account: string; items: StudyItem[] };
    uploaded.push(...payload.items);
    return new Response(JSON.stringify({ saved: payload.items.map(() => 1) }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as unknown as typeof fetch;

  try {
    const attemptIdMap = new Map<string, string>([
      [premadeRaw, premadeSrv],
      [drillRaw, drillSrv],
      [aiRaw, aiSrv],
    ]);
    // Persist premade + drill remaps in IndexedDB (simulating mid-sync remapGuestStudyHrefs);
    // leave AI remap only in attemptIdMap to verify importStudy also remaps in-memory.
    const persistedUpdates = await remapGuestStudyHrefs({ [premadeRaw]: premadeSrv, [drillRaw]: drillSrv });
    assert.equal(persistedUpdates, 2, "remapGuestStudyHrefs must update only matching guest items");
    assert.equal(
      idb.rows.get(entryKey("guest", course, premadeNote.id))?.item.updatedAt,
      premadeNote.updatedAt,
      "remapGuestStudyHrefs must not mutate updatedAt",
    );

    const res = await importStudy(undefined, {
      attemptIdMap,
      deferAttemptIds: new Set([failedRaw]),
    });
    assert.equal(res.imported, 4, "all 4 non-deferred guest study items must import");
    assert.equal(res.deferred, 1, "study item referencing failed attempt must be deferred");
    assert.equal(res.rejected, 0);

    const byId = new Map(uploaded.map((item) => [item.id, item]));
    assert.equal(byId.get(premadeNote.id)?.href, `/courses/${course}?view=review&attempt=${premadeSrv}&question=pk-v1-q1`);
    assert.equal(byId.get(drillConfidence.id)?.href, `/courses/${course}?view=review&attempt=${drillSrv}&question=pk-v1-q2`);
    assert.equal(byId.get(aiNote.id)?.href, `/courses/${course}?view=review&attempt=${aiSrv}&question=custom-q3`);
    assert.equal(byId.get(plainNote.id)?.href, `/courses/${course}?view=study`, "non-attempt href must remain untouched");
    assert.equal(byId.has(deferredNote.id), false, "deferred study item must not be uploaded");

    // Deferred guest item remains intact in IndexedDB with original raw attempt UUID for retry.
    const retainedGuest = idb.rows.get(entryKey("guest", course, deferredNote.id));
    assert.ok(retainedGuest, "deferred guest study item must remain in IndexedDB");
    assert.equal(retainedGuest.item.href, deferredNote.href, "deferred guest study item must keep original raw attempt UUID");

    // Unsure confidence overlay built by mergeReviewItemsWithLocalConfidence resolves to the remapped server attempt ID.
    const overlay = mergeReviewItemsWithLocalConfidence([], byId, true, Date.now(), new Set([drillSrv]));
    assert.equal(overlay.length, 1);
    assert.equal(overlay[0]?.id, "pk-v1-q2");
    assert.equal(overlay[0]?.attemptId, drillSrv, "confidence review item must resolve to remapped server attempt ID");
  } finally {
    globalThis.fetch = prevFetch;
    Object.defineProperty(globalThis, "indexedDB", { value: prevIdb, configurable: true, writable: true });
  }
}

// SM-2 flashcard scheduler, legacy card defaults, ease floor, and batch size clamping checks.
{
  const now = 1_760_000_000_000;
  const freshPreviews = previewCardIntervals({}, now);
  assert.equal(freshPreviews.again.preview, "10m");
  assert.equal(freshPreviews.hard.preview, "12h");
  assert.equal(freshPreviews.good.preview, "1d");
  assert.equal(freshPreviews.easy.preview, "4d");
  assert.equal(freshPreviews.good.ease, DEFAULT_CARD_EASE);
  assert.equal(freshPreviews.easy.ease, 2.65);

  const afterFirstGood = scheduleSm2Card({}, "good", now);
  assert.equal(afterFirstGood.streak, 1);
  assert.equal(afterFirstGood.intervalDays, 1);
  assert.equal(afterFirstGood.lapses, 0);

  const secondPreviews = previewCardIntervals(afterFirstGood, now);
  assert.equal(secondPreviews.again.preview, "10m");
  assert.equal(secondPreviews.hard.preview, "1d");
  assert.equal(secondPreviews.good.preview, "4d");
  assert.equal(secondPreviews.easy.preview, "7d");

  // Legacy card without ease/intervalDays/lapses/lastReviewedAt uses safe defaults.
  const legacyCard: StudyItem = {
    id: "card-legacy",
    kind: "card",
    title: "Legacy prompt",
    body: "Legacy answer",
    streak: 2,
    updatedAt: now,
  };
  const legacyGood = scheduleSm2Card(legacyCard, "good", now);
  assert.equal(legacyGood.streak, 3);
  assert.equal(legacyGood.ease, DEFAULT_CARD_EASE);
  assert.equal(legacyGood.intervalDays, 8);
  assert.equal(legacyGood.lapses, 0);

  // Repeated Again ratings enforce MIN_CARD_EASE floor (1.3) and increment lapses.
  let lapsed = scheduleSm2Card({ ease: 1.4, streak: 3, intervalDays: 10, lapses: 1 }, "again", now);
  assert.equal(lapsed.streak, 0);
  assert.equal(lapsed.ease, MIN_CARD_EASE);
  assert.equal(lapsed.lapses, 2);
  lapsed = scheduleSm2Card(lapsed, "again", now);
  assert.equal(lapsed.ease, MIN_CARD_EASE);
  assert.equal(lapsed.lapses, 3);

  // Batch size clamping
  assert.equal(clampReviewBatchSize(undefined), 5);
  assert.equal(clampReviewBatchSize(0), 1);
  assert.equal(clampReviewBatchSize(15), 15);
  assert.equal(clampReviewBatchSize(25), 25);
  assert.equal(clampReviewBatchSize(99), 25);
  assert.equal(clampReviewBatchSize(12.5), 5);
}

// ---------------------------------------------------------------------------
// Scenario 10: Pending older-timestamp local rows, study-plan merges, and canonical match
// ---------------------------------------------------------------------------
{
  const now = Date.now();

  // 10a. Pending older-timestamp non-plan items (card & mistake note) are NOT overwritten by newer remote rows.
  const olderCard: StudyItem = {
    id: "card-offline-1",
    kind: "card",
    title: "Offline edited card front",
    body: "Offline edited card back",
    streak: 2,
    updatedAt: now - 60_000,
  };
  const newerRemoteCard: StudyItem = {
    id: "card-offline-1",
    kind: "card",
    title: "Remote card front",
    body: "Remote card back",
    streak: 1,
    updatedAt: now - 5_000,
  };
  const olderNote: StudyItem = {
    id: "mistake:pk-v1-q12",
    kind: "note",
    title: "Clearance question",
    body: "Offline edited mistake note",
    category: "Calculation",
    updatedAt: now - 60_000,
  };
  const newerRemoteNote: StudyItem = {
    id: "mistake:pk-v1-q12",
    kind: "note",
    title: "Clearance question",
    body: "Remote mistake note",
    category: "Recall gap",
    updatedAt: now - 5_000,
  };

  await withMockEnv([newerRemoteCard, newerRemoteNote], async ({ db, posted }) => {
    db.seed(account, course, olderCard, true);
    db.seed(account, course, olderNote, true);

    const result = await syncStudyCourse(course);
    assert.equal(posted.length, 0, "conflicting older non-plan pending items must not be blindly uploaded");
    assert.equal(result.uploaded, 0);
    assert.equal(result.conflicts, 2, "both conflicting pending non-plan items report conflicts");
    assert.equal(
      isStudyRetryableError(result.status),
      true,
      `conflicting non-plan sync must return retryable status (got "${result.status}")`,
    );

    const savedCard = db.rows.get(entryKey(account, course, olderCard.id));
    assert.deepEqual(savedCard?.item, olderCard, "pending older card must not be overwritten by newer remote copy");
    assert.equal(savedCard?.pending, true, "conflicting pending older card must remain pending");

    const savedNote = db.rows.get(entryKey(account, course, olderNote.id));
    assert.deepEqual(savedNote?.item, olderNote, "pending older mistake note must not be overwritten by newer remote copy");
    assert.equal(savedNote?.pending, true, "conflicting pending older mistake note must remain pending");
  });

  // 10b. Pending older-timestamp local entry matching remote by canonicalStudyItem clears pending without conflict.
  const matchingLocal: StudyItem = {
    updatedAt: now - 50_000,
    category: "Calculation",
    body: "Same canonical body",
    title: "Same title",
    kind: "note",
    id: "mistake:pk-v1-match",
  };
  const matchingRemote: StudyItem = {
    id: "mistake:pk-v1-match",
    kind: "note",
    title: "Same title",
    body: "Same canonical body",
    category: "Calculation",
    updatedAt: now - 1_000,
  };

  await withMockEnv([matchingRemote], async ({ db, posted }) => {
    db.seed(account, course, matchingLocal, true);

    const result = await syncStudyCourse(course);
    assert.equal(posted.length, 0, "canonical match does not require upload");
    assert.equal(result.conflicts, 0, "canonical match must not report a conflict");
    assert.equal(result.status, "Synced");

    const saved = db.rows.get(entryKey(account, course, matchingLocal.id));
    assert.equal(saved?.pending, false, "canonical match must clear pending to false");
    assert.equal(saved?.item.updatedAt, matchingRemote.updatedAt);
  });

  // 10c. Pending older-timestamp study-plan merges defined local fields with newer remote plan and uploads within 5m bound.
  const remotePlan: StudyItem = {
    id: "study-plan",
    kind: "plan",
    title: "Study plan",
    body: "",
    examDate: "2026-05-10",
    minutes: 30,
    completed: ["OBJ-1:30:0", "OBJ-1:30:1"],
    updatedAt: now + 60_000, // remote clock 60s ahead of local
  };
  const localOlderPlan: StudyItem = {
    id: "study-plan",
    kind: "plan",
    title: "Study plan",
    body: "",
    examDate: "2026-05-20",
    // minutes intentionally undefined to confirm remote minutes is preserved
    completed: ["OBJ-1:30:1", "OBJ-1:30:2"],
    updatedAt: now - 30_000,
  };

  await withMockEnv([remotePlan], async ({ db, posted }) => {
    db.seed(account, course, localOlderPlan, true);

    const beforeSync = Date.now();
    const result = await syncStudyCourse(course);
    const afterSync = Date.now();

    assert.equal(result.conflicts, 0, "study-plan merge must not report a conflict");
    assert.equal(result.uploaded, 1, "merged study-plan must be uploaded");
    assert.equal(result.status, "Synced");
    assert.equal(posted.length, 1);

    const uploadedPlan = posted[0]!.items[0]!;
    assert.equal(uploadedPlan.id, "study-plan");
    assert.equal(uploadedPlan.examDate, "2026-05-20", "defined local examDate wins");
    assert.equal(uploadedPlan.minutes, 30, "undefined local minutes preserves remote minutes");
    assert.deepEqual(
      uploadedPlan.completed,
      ["OBJ-1:30:0", "OBJ-1:30:1", "OBJ-1:30:2"],
      "completed steps must be the deduplicated union of remote and local",
    );
    assert.ok(
      uploadedPlan.updatedAt > remotePlan.updatedAt,
      "merged plan updatedAt must exceed remote updatedAt so server ON CONFLICT updates",
    );
    assert.ok(
      uploadedPlan.updatedAt <= afterSync + 300_000 && uploadedPlan.updatedAt >= beforeSync,
      "merged plan updatedAt must stay within the 5-minute server future clock bound",
    );

    const storedPlan = db.rows.get(entryKey(account, course, "study-plan"));
    assert.equal(storedPlan?.pending, false, "merged study-plan marked synced after POST confirms saved === 1");
    assert.deepEqual(storedPlan?.item, uploadedPlan);
  });

  // 10d. mergeStudyPlan clamps updatedAt to now + 300_000 even when remote timestamp exceeds 5-minute future bound.
  {
    const fixedNow = 1_760_000_000_000;
    const farFutureRemote: StudyItem = {
      id: "study-plan",
      kind: "plan",
      title: "Study plan",
      body: "",
      examDate: "2026-05-10",
      minutes: 20,
      completed: ["step-a"],
      updatedAt: fixedNow + 600_000,
    };
    const localPlan: StudyItem = {
      id: "study-plan",
      kind: "plan",
      title: "Study plan",
      body: "",
      examDate: "2026-05-15",
      minutes: 45,
      completed: ["step-b"],
      updatedAt: fixedNow - 10_000,
    };
    const merged = mergeStudyPlan(farFutureRemote, localPlan, fixedNow);
    assert.equal(merged.examDate, "2026-05-15");
    assert.equal(merged.minutes, 45);
    assert.deepEqual(merged.completed, ["step-a", "step-b"]);
    assert.equal(
      merged.updatedAt,
      fixedNow + 300_000,
      "mergeStudyPlan must never exceed the 5-minute server future clock bound",
    );
  }
}

// ---------------------------------------------------------------------------
// Scenario 11: Pre-ready functional patch queue replay preserves hydrated server fields
// ---------------------------------------------------------------------------
{
  const hydratedPlan: StudyItem = {
    id: "study-plan",
    kind: "plan",
    title: "Study plan",
    body: "",
    examDate: "2026-05-10",
    minutes: 45,
    completed: ["OBJ-1:45:0", "OBJ-1:45:1"],
    updatedAt: 1_760_000_000_000,
  };
  const hydratedItems = new Map<string, StudyItem>([["study-plan", hydratedPlan]]);

  // Simulate calling setPlan({ examDate }) while study.ready === false.
  const queue = new Map<string, StudyItemPatch[]>([
    [
      "study-plan",
      [
        (current) => ({
          id: "study-plan",
          kind: "plan",
          title: "Study plan",
          body: "",
          ...current,
          examDate: "2026-06-01",
          updatedAt: 1_760_000_005_000,
        }),
      ],
    ],
  ]);

  const replayed = applyStudyPatchQueue(hydratedItems, queue);
  assert.equal(replayed.length, 1);
  assert.equal(replayed[0]!.examDate, "2026-06-01", "queued examDate patch applied");
  assert.equal(replayed[0]!.minutes, 45, "hydrated server minutes preserved");
  assert.deepEqual(
    replayed[0]!.completed,
    ["OBJ-1:45:0", "OBJ-1:45:1"],
    "hydrated server completed steps preserved",
  );

  // Chained pre-ready patches for the same item compose in order on top of hydrated state.
  const chainedQueue = new Map<string, StudyItemPatch[]>([
    [
      "study-plan",
      [
        (current) => ({
          id: "study-plan",
          kind: "plan",
          title: "Study plan",
          body: "",
          ...current,
          examDate: "2026-06-02",
          updatedAt: 1_760_000_006_000,
        }),
        (current) => ({
          id: "study-plan",
          kind: "plan",
          title: "Study plan",
          body: "",
          ...current,
          completed: [...(current?.completed ?? []), "OBJ-1:45:2"],
          updatedAt: 1_760_000_007_000,
        }),
      ],
    ],
  ]);
  const chainedReplayed = applyStudyPatchQueue(hydratedItems, chainedQueue);
  assert.equal(chainedReplayed.length, 1);
  assert.equal(chainedReplayed[0]!.examDate, "2026-06-02");
  assert.equal(chainedReplayed[0]!.minutes, 45);
  assert.deepEqual(chainedReplayed[0]!.completed, ["OBJ-1:45:0", "OBJ-1:45:1", "OBJ-1:45:2"]);
}

// ---------------------------------------------------------------------------
// Scenario 12: StudyDesk patch queue and MistakeNoteDrawer unload flush wiring
// ---------------------------------------------------------------------------
{
  const studyDeskSource = readFileSync("components/finals/StudyDesk.tsx", "utf8");
  const mistakeNoteSource = readFileSync("components/finals/MistakeNoteControls.tsx", "utf8");
  assert.match(
    mistakeNoteSource,
    /window\.addEventListener\('pagehide',\s*handlePageHide\)/,
    "MistakeNoteDrawer must register a pagehide listener to flush debounced notes on unload",
  );
  assert.match(
    mistakeNoteSource,
    /document\.addEventListener\('visibilitychange',\s*handleVisibilityChange\)/,
    "MistakeNoteDrawer must register a visibilitychange listener to flush debounced notes when hidden",
  );
  assert.match(
    mistakeNoteSource,
    /document\.visibilityState === 'hidden'[\s\S]{0,80}flushPendingSync\(\)/,
    "MistakeNoteDrawer visibilitychange handler must flush pendingRef.current when hidden",
  );
  assert.match(
    studyDeskSource,
    /study\.patch\('study-plan',\s*\(current\)\s*=>\s*\(\{[\s\S]{0,200}\.\.\.current,[\s\S]{0,80}\.\.\.patch/,
    "StudyDesk.setPlan must queue functional patches via study.patch against hydrated current plan",
  );

  const studyRouteSource = readFileSync("app/api/finals/[course]/study/route.ts", "utf8");
  assert.match(
    studyRouteSource,
    /excerpt:\s*z\.string\(\)\.max\(1000\)\.optional\(\)/,
    "POST /api/finals/[course]/study schema must allow optional excerpt capped at 1000 chars",
  );
}

// ---------------------------------------------------------------------------
// Push-only saves, saved===0 fallback, single IDB open, confidence gating,
// unmount timer cleanup, and multi-user continuity
// ---------------------------------------------------------------------------

// 1. Confidence-only review refetch gating
{
  assert.equal(hasUploadedConfidence([]), false, "empty uploadedIds must not trigger review refetch");
  assert.equal(
    hasUploadedConfidence(["card-1", "note-1", "guide-1", "quiz-1", "study-plan", "mistake:pk-v1-q1"]),
    false,
    "non-confidence items must not trigger review refetch",
  );
  assert.equal(
    hasUploadedConfidence(["card-1", "confidence:pk-v1-q1"]),
    true,
    "confidence item upload must trigger review refetch",
  );

  const useStudySrc = fs.readFileSync(path.join(process.cwd(), "components/finals/useStudy.ts"), "utf8");
  assert.match(
    useStudySrc,
    /timer\.current\s*=\s*setTimeout\(push,\s*450\)/,
    "save() must debounce pushPending (push), not full sync (refresh)",
  );
  assert.match(
    useStudySrc,
    /return\s*\(\)\s*=>\s*\{\s*clearTimeout\(timer\.current\);/,
    "useStudy useEffect cleanup must clear timer.current on unmount",
  );
  assert.doesNotMatch(
    useStudySrc,
    /local\.some\(/,
    "sync() must use O(R + L) Map lookup instead of O(R x L) local.some()",
  );
}

// 2. Push-only saves: 0 GETs, 1 POST, 1 IDB open, only pending===true items sent
{
  const idb = createFakeStudyIndexedDB();
  const syncedCard: StudyItem = { id: "card-synced", kind: "card", title: "Synced", body: "Done", updatedAt: 1_000 };
  const pendingCard: StudyItem = { id: "card-pending", kind: "card", title: "Pending", body: "Edit", updatedAt: 2_000 };
  const otherUserCard: StudyItem = { id: "card-other", kind: "card", title: "Other", body: "User B", updatedAt: 2_500 };
  const pendingConfidence: StudyItem = {
    id: "confidence:pk-v1-q10",
    kind: "note",
    title: "Q10",
    body: "Unsure",
    confidence: 1,
    updatedAt: 3_000,
  };
  idb.seed(account, course, syncedCard, false);
  idb.seed(account, course, pendingCard, true);
  idb.seed("student-other", course, otherUserCard, true);

  let getCalls = 0;
  const postedBatches: Array<{ account: string; items: StudyItem[] }> = [];
  (globalThis as unknown as { indexedDB: unknown }).indexedDB = idb.fakeIndexedDB;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (!init?.method || init.method === "GET") {
      getCalls++;
      return new Response(JSON.stringify({ account, items: [], next: null }), { status: 200 });
    }
    const body = JSON.parse(String(init.body)) as { account: string; items: StudyItem[] };
    postedBatches.push(body);
    return new Response(JSON.stringify({ saved: body.items.map(() => 1) }), { status: 200 });
  }) as typeof fetch;

  try {
    idb.resetOpenCount();
    const cardRes = await pushPendingStudyCourse(course, account);
    assert.equal(getCalls, 0, "pushPendingStudyCourse must issue 0 GET requests on clean save");
    assert.equal(postedBatches.length, 1, "pushPendingStudyCourse must issue 1 POST request");
    assert.deepEqual(postedBatches[0].items.map((i) => i.id), ["card-pending"], "only pending item for owner is posted");
    assert.equal(idb.getOpenCount(), 1, "pushPendingStudyCourse reuses 1 IndexedDB connection");
    assert.equal(cardRes.status, "Synced");
    assert.equal(cardRes.uploaded, 1);
    assert.deepEqual(cardRes.uploadedIds, ["card-pending"]);
    assert.equal(hasUploadedConfidence(cardRes.uploadedIds), false, "card save must not trigger confidence review refetch");
    assert.equal(idb.rows.get(entryKey(account, course, "card-pending"))?.pending, false, "uploaded item marked pending: false");
    assert.equal(idb.rows.get(entryKey("student-other", course, "card-other"))?.pending, true, "other user pending item untouched");

    // Confidence save via pushPending triggers confidence gating
    idb.seed(account, course, pendingConfidence, true);
    idb.resetOpenCount();
    const confRes = await pushPendingStudyCourse(course, account);
    assert.equal(getCalls, 0, "confidence push issues 0 GET requests");
    assert.equal(idb.getOpenCount(), 1, "confidence push reuses 1 IndexedDB connection");
    assert.deepEqual(confRes.uploadedIds, ["confidence:pk-v1-q10"]);
    assert.equal(hasUploadedConfidence(confRes.uploadedIds), true, "confidence save triggers review refetch");

    // No pending items -> 0 GETs, 0 POSTs
    const beforePosts = postedBatches.length;
    const noopRes = await pushPendingStudyCourse(course, account);
    assert.equal(postedBatches.length, beforePosts, "pushPending with no pending items issues 0 POSTs");
    assert.equal(noopRes.status, "Synced");
    assert.equal(noopRes.uploaded, 0);
  } finally {
    (globalThis as unknown as { indexedDB?: unknown }).indexedDB = originalIndexedDB;
    globalThis.fetch = originalFetch;
  }
}

// 3. Push-only batching (>20 items), 409 binary-split retry, and 5xx/401 pending preservation
{
  const idb = createFakeStudyIndexedDB();
  const now = Date.now();
  for (let i = 0; i < 25; i++) {
    idb.seed(account, course, {
      id: `push-batch-${String(i).padStart(2, "0")}`,
      kind: "card",
      title: `Card ${i}`,
      body: `Body ${i}`,
      updatedAt: now - 10_000 + i,
    }, true);
  }
  const postSizes: number[] = [];
  (globalThis as unknown as { indexedDB: unknown }).indexedDB = idb.fakeIndexedDB;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(init?.method, "POST", "batched pushPending must only POST");
    const body = JSON.parse(String(init.body)) as { items: StudyItem[] };
    postSizes.push(body.items.length);
    return new Response(JSON.stringify({ saved: body.items.map(() => 1) }), { status: 200 });
  }) as typeof fetch;

  try {
    idb.resetOpenCount();
    const res = await pushPendingStudyCourse(course, account);
    assert.deepEqual(postSizes, [20, 5], "25 pending items split into batches of 20 and 5");
    assert.equal(res.uploaded, 25);
    assert.equal(idb.getOpenCount(), 1, "multi-batch pushPending still opens IndexedDB once");

    // 500 server outage preserves pending: true
    idb.seed(account, course, { id: "card-500", kind: "card", title: "500", body: "Keep", updatedAt: now }, true);
    globalThis.fetch = (async () => new Response("server error", { status: 500 })) as typeof fetch;
    const err500 = await pushPendingStudyCourse(course, account);
    assert.equal(err500.status, "Saved locally · retry when online");
    assert.equal(err500.uploaded, 0);
    assert.equal(idb.rows.get(entryKey(account, course, "card-500"))?.pending, true, "500 keeps pending: true");

    // 401 auth outage preserves pending: true
    globalThis.fetch = (async () => new Response("unauthorized", { status: 401 })) as typeof fetch;
    const err401 = await pushPendingStudyCourse(course, account);
    assert.equal(err401.status, "Saved locally · retry when online");
    assert.equal(idb.rows.get(entryKey(account, course, "card-500"))?.pending, true, "401 keeps pending: true");
  } finally {
    (globalThis as unknown as { indexedDB?: unknown }).indexedDB = originalIndexedDB;
    globalThis.fetch = originalFetch;
  }
}

// 4. saved === 0 conflict in pushPending falls back to full sync(), preserves conflicting pending non-plan item,
// pulls non-conflicting remote updates, preserves sibling uploadedIds, and merges study-plan conflicts cleanly
{
  const idb = createFakeStudyIndexedDB();
  const staleCard: StudyItem = { id: "card-conflict", kind: "card", title: "Stale tab", body: "Old", updatedAt: 1_000 };
  const newerRemote: StudyItem = { id: "card-conflict", kind: "card", title: "Other device", body: "New", updatedAt: 5_000 };
  const otherDeviceNote: StudyItem = { id: "note-other-device", kind: "note", title: "From tablet", body: "Synced", updatedAt: 6_000 };
  const siblingConf: StudyItem = { id: "confidence:pk-v1-q77", kind: "note", title: "Q77", body: "Unsure", confidence: 1, updatedAt: 2_000 };
  idb.seed(account, course, staleCard, true);
  idb.seed(account, course, siblingConf, true);

  let getCalls = 0;
  let postCalls = 0;
  (globalThis as unknown as { indexedDB: unknown }).indexedDB = idb.fakeIndexedDB;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (!init?.method || init.method === "GET") {
      getCalls++;
      return new Response(JSON.stringify({ account, items: [newerRemote, otherDeviceNote, siblingConf], next: null }), { status: 200 });
    }
    postCalls++;
    const body = JSON.parse(String(init.body)) as { items: StudyItem[] };
    return new Response(JSON.stringify({
      saved: body.items.map((item) => (item.id === "card-conflict" ? 0 : 1)),
    }), { status: 200 });
  }) as typeof fetch;

  try {
    const res = await pushPendingStudyCourse(course, account);
    assert.equal(postCalls, 1, "pushPending sends 1 POST before conflict fallback");
    assert.equal(getCalls, 1, "saved === 0 triggers full sync GET fallback");
    assert.equal(res.conflicts, 1, "conflict count preserved without double-counting across fallback");
    assert.equal(res.uploaded, 1, "sibling uploaded count preserved across fallback");
    assert.deepEqual(res.uploadedIds, ["confidence:pk-v1-q77"], "sibling uploadedIds preserved across fallback");
    assert.equal(hasUploadedConfidence(res.uploadedIds), true, "sibling confidence upload still triggers review refetch");
    assert.equal(res.status, "Saved locally · retry when online", "conflict status surfaced");
    assert.deepEqual(
      idb.rows.get(entryKey(account, course, "card-conflict"))?.item,
      staleCard,
      "fallback full sync preserves conflicting local pending non-plan item",
    );
    assert.equal(
      idb.rows.get(entryKey(account, course, "card-conflict"))?.pending,
      true,
      "conflicting local pending non-plan item remains pending",
    );
    assert.deepEqual(
      idb.rows.get(entryKey(account, course, "note-other-device"))?.item,
      otherDeviceNote,
      "fallback full sync pulls non-conflicting remote items into IndexedDB",
    );
  } finally {
    (globalThis as unknown as { indexedDB?: unknown }).indexedDB = originalIndexedDB;
    globalThis.fetch = originalFetch;
  }

  // 4b. saved === 0 on study-plan in pushPending falls back to sync(), merges via mergeStudyPlan, and uploads cleanly
  const planIdb = createFakeStudyIndexedDB();
  const now = Date.now();
  const remotePlan: StudyItem = {
    id: "study-plan",
    kind: "plan",
    title: "Study plan",
    body: "",
    examDate: "2026-05-10",
    minutes: 30,
    completed: ["OBJ-1:30:0"],
    updatedAt: now + 30_000,
  };
  const localPlan: StudyItem = {
    id: "study-plan",
    kind: "plan",
    title: "Study plan",
    body: "",
    examDate: "2026-05-20",
    completed: ["OBJ-1:30:1"],
    updatedAt: now - 30_000,
  };
  planIdb.seed(account, course, localPlan, true);
  let planGetCalls = 0;
  let planPostCalls = 0;
  let latestRemotePlan = remotePlan;
  (globalThis as unknown as { indexedDB: unknown }).indexedDB = planIdb.fakeIndexedDB;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (!init?.method || init.method === "GET") {
      planGetCalls++;
      return new Response(JSON.stringify({ account, items: [latestRemotePlan], next: null }), { status: 200 });
    }
    planPostCalls++;
    const body = JSON.parse(String(init.body)) as { items: StudyItem[] };
    const saved = body.items.map((item) => {
      if (item.updatedAt > latestRemotePlan.updatedAt) {
        latestRemotePlan = item;
        return 1;
      }
      return 0;
    });
    return new Response(JSON.stringify({ saved }), { status: 200 });
  }) as typeof fetch;

  try {
    const planRes = await pushPendingStudyCourse(course, account);
    assert.equal(planGetCalls, 1, "study-plan saved === 0 triggers full sync fallback");
    assert.equal(planPostCalls, 2, "initial stale POST + merged study-plan POST");
    assert.equal(planRes.conflicts, 0, "merged study-plan conflict resolves cleanly");
    assert.equal(planRes.uploaded, 1, "merged study-plan uploaded");
    assert.equal(planRes.status, "Synced");
    assert.equal(latestRemotePlan.examDate, "2026-05-20");
    assert.equal(latestRemotePlan.minutes, 30);
    assert.deepEqual(latestRemotePlan.completed, ["OBJ-1:30:0", "OBJ-1:30:1"]);
  } finally {
    (globalThis as unknown as { indexedDB?: unknown }).indexedDB = originalIndexedDB;
    globalThis.fetch = originalFetch;
  }
}

// 5. Full sync with 150 remote items reuses 1 IndexedDB connection and reconciles via Map
{
  const idb = createFakeStudyIndexedDB();
  const remote150: StudyItem[] = Array.from({ length: 150 }, (_, i) => ({
    id: `r-item-${String(i).padStart(3, "0")}`,
    kind: "card",
    title: `Remote ${i}`,
    body: `Body ${i}`,
    updatedAt: 2_000 + i,
  }));
  // Seed 1 local older item (should be updated by remote) and 1 local newer item (should upload)
  idb.seed(account, course, { ...remote150[0], title: "Older local", updatedAt: 1_000 }, false);
  idb.seed(account, course, { ...remote150[1], title: "Newer local", updatedAt: 9_000 }, true);

  (globalThis as unknown as { indexedDB: unknown }).indexedDB = idb.fakeIndexedDB;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    if (!init?.method || init.method === "GET") {
      const after = url.searchParams.get("after") || "";
      const page = remote150.filter((item) => item.id > after).slice(0, 50);
      const next = page.length === 50 ? page[page.length - 1].id : null;
      return new Response(JSON.stringify({ account, items: page, next }), { status: 200 });
    }
    const body = JSON.parse(String(init.body)) as { items: StudyItem[] };
    return new Response(JSON.stringify({ saved: body.items.map(() => 1) }), { status: 200 });
  }) as typeof fetch;

  try {
    idb.resetOpenCount();
    const res = await syncStudyCourse(course);
    assert.equal(idb.getOpenCount(), 1, "full sync opens IndexedDB exactly once");
    assert.equal(res.status, "Synced");
    assert.equal(res.uploaded, 1);
    assert.equal(idb.rows.get(entryKey(account, course, remote150[0].id))?.item.title, "Remote 0", "older local overwritten by remote");
    assert.equal(idb.rows.get(entryKey(account, course, remote150[1].id))?.item.title, "Newer local", "newer local preserved and uploaded");
  } finally {
    (globalThis as unknown as { indexedDB?: unknown }).indexedDB = originalIndexedDB;
    globalThis.fetch = originalFetch;
  }
}

// 6. Continuity verification: 2 students + 1 guest (offline, reconnect, guest import, account switch, stale-tab conflict)
{
  const idb = createFakeStudyIndexedDB();
  const studentA = "student-a";
  const studentB = "student-b";
  let activeSession: string | null = studentA;
  let offline = true;
  const serverByUser = new Map<string, Map<string, StudyItem>>([
    [studentA, new Map()],
    [studentB, new Map()],
  ]);

  (globalThis as unknown as { indexedDB: unknown }).indexedDB = idb.fakeIndexedDB;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (offline) throw new TypeError("Failed to fetch");
    const url = new URL(String(input), "http://localhost");
    if (!init?.method || init.method === "GET") {
      if (!activeSession) {
        return new Response(JSON.stringify({ account: null, items: [] }), { status: 200 });
      }
      const store = serverByUser.get(activeSession)!;
      const after = url.searchParams.get("after") || "";
      const sorted = [...store.values()].sort((a, b) => a.id.localeCompare(b.id)).filter((i) => i.id > after);
      const page = sorted.slice(0, 50);
      const next = page.length === 50 ? page[page.length - 1].id : null;
      return new Response(JSON.stringify({ account: activeSession, items: page, next }), { status: 200 });
    }
    if (!activeSession) return new Response("Unauthorized", { status: 401 });
    const body = JSON.parse(String(init.body)) as { account: string; items: StudyItem[] };
    if (body.account !== activeSession) return new Response("Account mismatch", { status: 409 });
    const store = serverByUser.get(activeSession)!;
    const saved = body.items.map((item) => {
      const existing = store.get(item.id);
      if (!existing || item.updatedAt > existing.updatedAt) {
        store.set(item.id, structuredClone(item));
        return 1;
      }
      return 0;
    });
    return new Response(JSON.stringify({ saved }), { status: 200 });
  }) as typeof fetch;

  try {
    // Student A saves offline -> push fails transiently, pending preserved
    const aNote: StudyItem = { id: "note-a", kind: "note", title: "A offline", body: "Draft A", updatedAt: 1_000 };
    idb.seed(studentA, course, aNote, true);
    const offlinePush = await pushPendingStudyCourse(course, studentA);
    assert.equal(offlinePush.status, "Saved locally · retry when online");
    assert.equal(idb.rows.get(entryKey(studentA, course, "note-a"))?.pending, true, "offline pending preserved");

    // Reconnect -> Student A pushes cleanly
    offline = false;
    const onlinePush = await pushPendingStudyCourse(course, studentA);
    assert.equal(onlinePush.status, "Synced");
    assert.equal(serverByUser.get(studentA)!.get("note-a")?.body, "Draft A");

    // Guest work imports into Student A without leaking into Student B
    const guestCard: StudyItem = { id: "guest-card", kind: "card", title: "Guest", body: "Imported", updatedAt: 2_000 };
    idb.seed("guest", course, guestCard, true);
    const guestImport = await importStudy();
    assert.equal(guestImport.imported, 1);
    assert.equal(serverByUser.get(studentA)!.has("guest-card"), true);
    assert.equal(serverByUser.get(studentB)!.has("guest-card"), false, "no leakage into student B");

    // Switch session to Student B while Student A has a pending local item -> 409 prevents cross-account push
    const aUnsent: StudyItem = { id: "note-a-unsent", kind: "note", title: "A private", body: "Secret A", updatedAt: 3_000 };
    idb.seed(studentA, course, aUnsent, true);
    activeSession = studentB;
    const crossAccountPush = await pushPendingStudyCourse(course, studentA);
    assert.equal(crossAccountPush.uploaded, 0, "cross-account push must not upload student A items to student B");
    assert.equal(serverByUser.get(studentB)!.has("note-a-unsent"), false, "student B server has zero student A items");
    assert.equal(idb.rows.get(entryKey(studentA, course, "note-a-unsent"))?.pending, true, "student A item preserved locally");

    // Student B saves and syncs independently, then stale-tab conflict preserves local pending & never overwrites server
    const bCard: StudyItem = { id: "card-b", kind: "card", title: "B v1", body: "v1", updatedAt: 4_000 };
    idb.seed(studentB, course, bCard, true);
    const bPush = await pushPendingStudyCourse(course, studentB);
    assert.equal(bPush.status, "Synced");
    serverByUser.get(studentB)!.set("card-b", { ...bCard, title: "B v2 remote", updatedAt: 6_000 });
    idb.seed(studentB, course, { ...bCard, title: "B stale tab", updatedAt: 5_000 }, true);
    const bConflict = await pushPendingStudyCourse(course, studentB);
    assert.equal(bConflict.conflicts, 1, "stale-tab conflict detected");
    assert.equal(idb.rows.get(entryKey(studentB, course, "card-b"))?.item.title, "B stale tab", "local pending edit preserved on conflict");
    assert.equal(idb.rows.get(entryKey(studentB, course, "card-b"))?.pending, true, "conflicting local pending edit remains pending");
    assert.equal(serverByUser.get(studentB)!.get("card-b")?.title, "B v2 remote", "server newer edit never overwritten");
  } finally {
    (globalThis as unknown as { indexedDB?: unknown }).indexedDB = originalIndexedDB;
    globalThis.fetch = originalFetch;
  }
}

console.log("Study sync local-pending conflict and guest cleanup guard checks passed.");
