import assert from "node:assert/strict";
import { importStudy } from "../components/finals/useStudy";
import type { StudyItem } from "../lib/finals/study-items";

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

  return { fakeIndexedDB, rows, deletedKeys, seed };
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

console.log("Study sync local-pending conflict and guest cleanup guard checks passed.");
