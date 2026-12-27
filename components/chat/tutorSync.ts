import {
  classifyHttpStatus,
  parseRetryAfterMs,
  PermanentMergeError,
  TransientMergeError,
} from "@/lib/finals/guest-merge";

// Synchronize guest Tutor threads/skills into the signed-in account.
// Checks once per browser session even if localStorage lost the marker, and preserves
// the marker with an expiredSession warning when the signed guest cookie is missing/expired.
const marker = "p2-tutor-sync";
const sessionCheckedKey = "p2-tutor-sync-checked";
let checkedInMemory = false;
let pending: Promise<TutorSyncResult> | undefined;
const syncHosts = new Set<symbol>();
const syncListeners = new Set<TutorSyncListener>();

export type TutorSyncStatus = "imported" | "empty" | "missing_session" | "skipped";
export type TutorSyncResult = {
  status: TutorSyncStatus;
  threads: number;
  skills: number;
  imported: number;
  expiredSession: boolean;
};
export type TutorSyncListener = (result: TutorSyncResult) => void;

export function registerGuestTutorSyncHost(): () => void {
  const token = Symbol("guest-tutor-sync-host");
  syncHosts.add(token);
  return () => {
    syncHosts.delete(token);
  };
}

export function hasGuestTutorSyncHost(): boolean {
  return syncHosts.size > 0;
}

export function subscribeGuestTutorSync(listener: TutorSyncListener): () => void {
  syncListeners.add(listener);
  return () => {
    syncListeners.delete(listener);
  };
}

function notifyGuestTutorImported(result: TutorSyncResult): void {
  for (const listener of [...syncListeners]) {
    try {
      listener(result);
    } catch {
      /* isolate subscriber errors */
    }
  }
}

export function hasGuestTutorMarker(): boolean {
  try { return Boolean(localStorage.getItem(marker)); } catch { return false; }
}

export function clearGuestTutorMarker(): void {
  checkedInMemory = false;
  try { localStorage.removeItem(marker); } catch { /* optional storage */ }
  try { sessionStorage.removeItem(sessionCheckedKey); } catch { /* optional storage */ }
}

function isSessionChecked(): boolean {
  if (checkedInMemory) return true;
  try { return sessionStorage.getItem(sessionCheckedKey) === "1"; } catch { return false; }
}

function markSessionChecked(): void {
  checkedInMemory = true;
  try { sessionStorage.setItem(sessionCheckedKey, "1"); } catch { /* optional storage */ }
}

export function noteGuestTutorActivity() {
  checkedInMemory = false;
  try { localStorage.setItem(marker, "pending"); } catch { /* optional storage */ }
  try { sessionStorage.removeItem(sessionCheckedKey); } catch { /* optional storage */ }
}

export async function syncGuestTutor(options?: { force?: boolean }): Promise<TutorSyncResult> {
  const force = options?.force === true;
  const hasMarker = hasGuestTutorMarker();
  if (!force && !hasMarker && isSessionChecked()) {
    return { status: "skipped", threads: 0, skills: 0, imported: 0, expiredSession: false };
  }
  pending ??= fetch("/api/finals/tutor-import", { method: "POST" })
    .catch(() => {
      throw new TransientMergeError("Guest Tutor chats couldn’t sync. Check your connection and retry.");
    })
    .then(async (response): Promise<TutorSyncResult> => {
      if (!response.ok) {
        let message = "Guest Tutor chats could not sync yet. Use Retry import to try again.";
        try {
          const payload = await response.json() as { error?: unknown };
          if (typeof payload?.error === "string" && payload.error) message = payload.error;
        } catch { /* ignore non-JSON error bodies */ }
        if (classifyHttpStatus(response.status, response.headers) === "permanent") {
          throw new PermanentMergeError(message, response.status);
        }
        throw new TransientMergeError(message, response.status, parseRetryAfterMs(response.headers));
      }
      if (response.status === 204) {
        try { localStorage.removeItem(marker); } catch { /* optional storage */ }
        markSessionChecked();
        return { status: "empty", threads: 0, skills: 0, imported: 0, expiredSession: false };
      }
      let payload: { status?: unknown; threads?: unknown; skills?: unknown; imported?: unknown };
      try {
        payload = await response.json() as typeof payload;
      } catch {
        throw new TransientMergeError("Guest Tutor sync returned an unreadable response. Use Retry import to try again.");
      }
      if (!payload || typeof payload !== "object") {
        throw new TransientMergeError("Guest Tutor sync returned an unreadable response. Use Retry import to try again.");
      }
      const status = payload.status;
      const threads = typeof payload.threads === "number" && Number.isFinite(payload.threads) && payload.threads >= 0 ? payload.threads : 0;
      const skills = typeof payload.skills === "number" && Number.isFinite(payload.skills) && payload.skills >= 0 ? payload.skills : 0;
      const imported = typeof payload.imported === "number" && Number.isFinite(payload.imported) && payload.imported >= 0 ? payload.imported : threads + skills;
      if (status === "missing_session") {
        if (hasGuestTutorMarker()) {
          return { status: "missing_session", threads: 0, skills: 0, imported: 0, expiredSession: true };
        }
        markSessionChecked();
        return { status: "missing_session", threads: 0, skills: 0, imported: 0, expiredSession: false };
      }
      if (status === "imported" || status === "empty") {
        try { localStorage.removeItem(marker); } catch { /* optional storage */ }
        markSessionChecked();
        const result: TutorSyncResult = { status, threads, skills, imported, expiredSession: false };
        if (status === "imported") notifyGuestTutorImported(result);
        return result;
      }
      throw new TransientMergeError("Guest Tutor sync returned an unexpected response. Use Retry import to try again.");
    })
    .finally(() => { pending = undefined; });
  return pending;
}
