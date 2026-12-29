import type { StudyItem } from "./study-items";

export const STUDY_DB_NAME = "finals-study-v1";
export const STUDY_DB_VERSION = 1;
export const STUDY_STORE_NAME = "items";
export const STUDY_SCOPE_INDEX = "scope";
export const STUDY_GUEST_OWNER = "guest";

export type StudyEntry = {
  key: string;
  owner: string;
  course: string;
  item: StudyItem;
  pending: boolean;
};

export function openStudyDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("IndexedDB is unavailable in this browser."));
  }
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(STUDY_DB_NAME, STUDY_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STUDY_STORE_NAME)) {
        db.createObjectStore(STUDY_STORE_NAME, { keyPath: "key" }).createIndex(
          STUDY_SCOPE_INDEX,
          ["owner", "course"],
        );
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Could not open local study storage."));
  });
}
