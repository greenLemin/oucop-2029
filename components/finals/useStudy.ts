"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import type { StudyItem } from "@/lib/finals/study-items";
import { courseApi } from "@/lib/finals/links";
import {
  isPermanentHttpStatus,
  PermanentMergeError,
  TransientMergeError,
} from "@/lib/finals/guest-merge";
type Entry = {
  key: string;
  owner: string;
  course: string;
  item: StudyItem;
  pending: boolean;
};
const key = (owner: string, course: string, id: string) =>
  JSON.stringify([owner, course, id]);
const guest = "guest";
function store<T>(
  mode: IDBTransactionMode,
  fn: (s: IDBObjectStore) => IDBRequest<T>,
) {
  return new Promise<T>((resolve, reject) => {
    const open = indexedDB.open("finals-study-v1", 1);
    open.onupgradeneeded = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains("items"))
        db.createObjectStore("items", { keyPath: "key" }).createIndex("scope", [
          "owner",
          "course",
        ]);
    };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result,
        tx = db.transaction("items", mode),
        r = fn(tx.objectStore("items"));
      tx.oncomplete = () => {
        db.close();
        resolve(r.result);
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
      tx.onabort = () => {
        db.close();
        reject(tx.error);
      };
    };
  });
}
function deleteGuestEntryIfUnchanged(entry: Entry): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const open = indexedDB.open("finals-study-v1", 1);
    open.onupgradeneeded = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains("items"))
        db.createObjectStore("items", { keyPath: "key" }).createIndex("scope", [
          "owner",
          "course",
        ]);
    };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result,
        tx = db.transaction("items", "readwrite"),
        itemsStore = tx.objectStore("items");
      let deleted = false;
      const r = itemsStore.get(entry.key);
      r.onsuccess = () => {
        const current = r.result as Entry | undefined;
        if (current && current.item.updatedAt === entry.item.updatedAt) {
          itemsStore.delete(entry.key);
          deleted = true;
        }
      };
      tx.oncomplete = () => {
        db.close();
        resolve(deleted);
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
      tx.onabort = () => {
        db.close();
        reject(tx.error);
      };
    };
  });
}
const list = (owner: string, course: string): Promise<Entry[]> =>
  store("readonly", (s) => s.index("scope").getAll([owner, course]));
const put = (
  owner: string,
  course: string,
  item: StudyItem,
  pending: boolean,
) =>
  store("readwrite", (s) =>
    s.put({ key: key(owner, course, item.id), owner, course, item, pending }),
  );
const visible = (entries: Entry[]) =>
  entries
    .map((e) => e.item)
    .filter((i) => !i.deleted)
    .sort((a, b) => b.updatedAt - a.updatedAt);
function canonicalStudyItem(item: StudyItem): string {
  const rest: Record<string, unknown> = { ...item };
  delete rest.updatedAt;
  return JSON.stringify(rest, (_key, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).sort(([a], [b]) => a.localeCompare(b)),
        )
      : value,
  );
}

export type StudyImportResult = {
  imported: number;
  rejected: number;
  conflicts: number;
  errors: string[];
  transientErrors: string[];
};

type CourseSyncResult = {
  status: string;
  account: string | null;
  imported: number;
  rejected: number;
  conflicts: number;
  errors: string[];
  transientErrors: string[];
};

const interruptedMessage =
  "Guest study sync was interrupted. Remaining items are safe in this browser.";

async function sync(
  course: string,
  ready?: (account: string, items: StudyItem[]) => void,
  onGuestItemRemoved?: (count: number) => void,
): Promise<CourseSyncResult> {
  const path = courseApi(course) + "/study";
  let after = "",
    owner = "";
  const remote = new Map<string, StudyItem>();
  do {
    let r: Response;
    try {
      r = await fetch(path + "?after=" + encodeURIComponent(after), {
        cache: "no-store",
      });
    } catch {
      throw new TransientMergeError(interruptedMessage);
    }
    if (r.status === 404) {
      const guestEntries = await list(guest, course);
      if (!ready)
        return {
          status: "Sync delayed",
          account: null,
          imported: 0,
          rejected: guestEntries.length,
          conflicts: 0,
          errors: [],
          transientErrors: [],
        };
      throw new PermanentMergeError(
        "Study sync is unavailable for this course.",
        404,
      );
    }
    if (!r.ok) {
      if (isPermanentHttpStatus(r.status))
        throw new PermanentMergeError(
          "Study sync could not be completed for this course.",
          r.status,
        );
      throw new TransientMergeError(interruptedMessage, r.status);
    }
    let page: { account?: unknown; items?: unknown; next?: unknown };
    try {
      page = (await r.json()) as typeof page;
    } catch {
      throw new TransientMergeError(
        "Study sync could not be confirmed. Remaining items are safe in this browser.",
      );
    }
    if (
      !page ||
      typeof page !== "object" ||
      (page.account !== null && typeof page.account !== "string") ||
      !Array.isArray(page.items)
    ) {
      throw new TransientMergeError(
        "Study sync could not be confirmed. Remaining items are safe in this browser.",
      );
    }
    if (!page.account) {
      ready?.(guest, visible(await list(guest, course)));
      return {
        status: "Saved on this device",
        account: null,
        imported: 0,
        rejected: 0,
        conflicts: 0,
        errors: [],
        transientErrors: [],
      };
    }
    if (owner && owner !== page.account)
      throw new PermanentMergeError("Account changed.");
    owner = page.account;
    for (const item of page.items as StudyItem[]) remote.set(item.id, item);
    after = typeof page.next === "string" ? page.next : "";
  } while (after);

  const local = await list(owner, course),
    imports = await list(guest, course);
  const guestById = new Map(imports.map((entry) => [entry.item.id, entry]));

  for (const item of remote.values()) {
    if (
      !local.some(
        (e) => e.item.id === item.id && e.item.updatedAt >= item.updatedAt,
      )
    ) {
      await put(owner, course, item, false);
    }
  }
  ready?.(owner, visible(await list(owner, course)));

  const pending = new Map<string, { item: StudyItem; fromGuest: boolean }>();
  for (const entry of local) {
    if ((remote.get(entry.item.id)?.updatedAt ?? -1) < entry.item.updatedAt) {
      pending.set(entry.item.id, { item: entry.item, fromGuest: false });
    }
  }
  let imported = 0,
    rejected = 0,
    conflicts = 0,
    hasFailure = false;
  const errors: string[] = [],
    transientErrors: string[] = [];
  const conflictMessage = (
    fromGuest: boolean,
    guestEntry: Entry | undefined,
  ) =>
    fromGuest || guestEntry
      ? "A guest study item conflicted with a newer saved copy. Its local copy remains in this browser."
      : "A study item conflicted with a newer saved copy. Its local copy remains on this device.";
  for (const entry of imports) {
    const remoteItem = remote.get(entry.item.id);
    const remoteUpdatedAt = remoteItem?.updatedAt ?? -1;
    const localPendingUpdatedAt =
      pending.get(entry.item.id)?.item.updatedAt ?? -1;
    if (
      entry.item.updatedAt > Math.max(remoteUpdatedAt, localPendingUpdatedAt)
    ) {
      pending.set(entry.item.id, { item: entry.item, fromGuest: true });
    } else if (remoteItem && remoteUpdatedAt >= entry.item.updatedAt) {
      if (canonicalStudyItem(remoteItem) === canonicalStudyItem(entry.item)) {
        if (await deleteGuestEntryIfUnchanged(entry)) onGuestItemRemoved?.(1);
      } else {
        hasFailure = true;
        rejected++;
        conflicts++;
        errors.push(conflictMessage(true, entry));
      }
    }
  }

  for (const [id, { item, fromGuest }] of pending) {
    const guestEntry = guestById.get(id);
    let r: Response;
    try {
      r = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ account: owner, items: [item] }),
      });
    } catch {
      hasFailure = true;
      transientErrors.push(interruptedMessage);
      continue;
    }
    if (r.ok) {
      let saved: unknown;
      try {
        const payload = (await r.json()) as { saved?: unknown };
        saved =
          payload && typeof payload === "object" && Array.isArray(payload.saved)
            ? payload.saved[0]
            : undefined;
      } catch {
        hasFailure = true;
        transientErrors.push(
          "Study sync could not be confirmed. Remaining items are safe in this browser.",
        );
        continue;
      }
      if (saved === 1) {
        await put(owner, course, item, false);
        if (guestEntry) {
          if (await deleteGuestEntryIfUnchanged(guestEntry))
            onGuestItemRemoved?.(1);
        }
        if (fromGuest) imported++;
      } else if (saved === 0) {
        hasFailure = true;
        if (fromGuest || guestEntry) rejected++;
        conflicts++;
        errors.push(conflictMessage(fromGuest, guestEntry));
      } else {
        hasFailure = true;
        transientErrors.push(
          "Study sync returned an unexpected response. Remaining items are safe in this browser.",
        );
      }
    } else if (isPermanentHttpStatus(r.status)) {
      hasFailure = true;
      if (fromGuest || guestEntry) rejected++;
      errors.push(
        fromGuest || guestEntry
          ? "A guest study item could not be saved. Its local copy remains in this browser."
          : "A study item could not be saved. Its local copy remains on this device.",
      );
    } else {
      hasFailure = true;
      transientErrors.push(interruptedMessage);
    }
  }

  if (imported > 0) {
    ready?.(owner, visible(await list(owner, course)));
  }

  return {
    status: hasFailure ? "Saved locally · retry when online" : "Synced",
    account: owner,
    imported,
    rejected,
    conflicts,
    errors: [...new Set(errors)],
    transientErrors: [...new Set(transientErrors)],
  };
}
const ongoing = new Map<string, Promise<unknown>>();
function serialize<T>(course: string, fn: () => Promise<T>) {
  const job = (ongoing.get(course) ?? Promise.resolve())
    .catch(() => {})
    .then(fn);
  ongoing.set(course, job);
  return job;
}
export async function importStudy(
  onGuestItemRemoved?: (count: number) => void,
): Promise<StudyImportResult> {
  const rows = (await store("readonly", (s) => s.getAll())) as Entry[];
  const courses = new Set(
    rows.filter((e) => e.owner === guest).map((e) => e.course),
  );
  let imported = 0,
    rejected = 0,
    conflicts = 0;
  const errors: string[] = [],
    transientErrors: string[] = [];
  for (const course of courses) {
    try {
      const result = await serialize(course, () =>
        sync(course, undefined, onGuestItemRemoved),
      );
      if (!result.account && result.rejected === 0) {
        errors.push("Sign in again to sync guest study items.");
        continue;
      }
      imported += result.imported;
      rejected += result.rejected;
      conflicts += result.conflicts;
      errors.push(...result.errors);
      transientErrors.push(...result.transientErrors);
    } catch (cause) {
      const message =
        cause instanceof Error
          ? cause.message
          : "Guest study items could not be imported.";
      if (cause instanceof PermanentMergeError) errors.push(message);
      else transientErrors.push(message);
    }
  }
  return {
    imported,
    rejected,
    conflicts,
    errors: [...new Set(errors)],
    transientErrors: [...new Set(transientErrors)],
  };
}
export function useStudy(course: string) {
  const [items, setItems] = useState<StudyItem[]>([]),
    [status, setStatus] = useState("Loading…"),
    [ready, setReady] = useState(false);
  const owner = useRef(""),
    dirty = useRef(0),
    timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const queued = useRef(new Map<string, StudyItem>());
  const saveRef = useRef<(item: StudyItem) => boolean>(() => false);
  const refresh = useCallback(() => {
    if (!course) return;
    const revision = dirty.current;
    void serialize(course, () =>
      sync(course, (account, values) => {
        owner.current = account;
        setReady(true);
        if (dirty.current === revision) setItems(values);
      }),
    )
      .then((result) => {
        if (revision === dirty.current) setStatus(result.status);
      })
      .catch(() =>
        setStatus(
          owner.current
            ? "Saved locally · retry when online"
            : "Study storage unavailable. Reload to retry.",
        ),
      );
  }, [course]);
  useEffect(() => {
    refresh();
    window.addEventListener("online", refresh);
    return () => window.removeEventListener("online", refresh);
  }, [refresh]);
  const retry = useCallback(() => {
    if (!course) return;
    setStatus("Loading…");
    refresh();
  }, [course, refresh]);
  function save(item: StudyItem): boolean {
    if (!owner.current) {
      queued.current.set(item.id, item);
      setStatus("Still loading. Your changes will save when ready.");
      return false;
    }
    queued.current.delete(item.id);
    const revision = ++dirty.current,
      account = owner.current;
    const next = {
      ...item,
      updatedAt: Math.max(
        Date.now(),
        (items.find((i) => i.id === item.id)?.updatedAt ?? 0) + 1,
      ),
    };
    setItems((prev) =>
      [next, ...prev.filter((i) => i.id !== item.id)].filter((i) => !i.deleted),
    );
    setStatus("Saving…");
    void serialize(course, () => put(account, course, next, true))
      .then(() => {
        if (dirty.current !== revision) return;
        setStatus("Saved on this device");
        if (account !== guest) {
          clearTimeout(timer.current);
          timer.current = setTimeout(refresh, 450);
        }
      })
      .catch(() => setStatus("Could not save. Check device storage."));
    return true;
  }
  useEffect(() => {
    saveRef.current = save;
  });
  useEffect(() => {
    if (!ready) return;
    const pending = [...queued.current.values()];
    if (!pending.length) return;
    queued.current.clear();
    for (const item of pending) saveRef.current(item);
  }, [ready]);
  function remove(id: string) {
    const item = items.find((i) => i.id === id);
    if (item)
      save({
        ...item,
        deleted: true,
        title: "",
        body: "",
        sources: [],
        href: undefined,
      });
  }
  return { items, save, remove, status, ready, retry };
}
