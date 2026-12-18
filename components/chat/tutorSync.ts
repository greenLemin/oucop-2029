// The server authenticates the signed HttpOnly guest cookie and current account.
// Attempt transfer once per signed-in browser session even if localStorage is unavailable.
const marker = "p2-tutor-sync";
const sessionMarker = "p2-tutor-sync-done";
let pending: Promise<boolean> | undefined;
let synced = false;

function hasPendingMarker() {
  try { return Boolean(localStorage.getItem(marker)); } catch { return false; }
}

function hasSessionSynced() {
  try { return sessionStorage.getItem(sessionMarker) === "1"; } catch { return false; }
}

export function noteGuestTutorActivity() {
  synced = false;
  try { sessionStorage.removeItem(sessionMarker); } catch { /* optional storage */ }
  try { localStorage.setItem(marker, "pending"); } catch { /* optional storage */ }
}

export async function syncGuestTutor(force = false): Promise<boolean> {
  if (pending) return pending;
  if (!force && !hasPendingMarker() && (synced || hasSessionSynced())) return false;
  pending = fetch("/api/finals/tutor-import", { method: "POST" })
    .then(async (response) => {
      if (!response.ok) {
        let message = "Guest Tutor chats couldn’t sync. Reload to try again.";
        try {
          const body = (await response.json()) as { error?: unknown };
          if (typeof body?.error === "string" && body.error.trim()) message = body.error;
        } catch { /* fallback to default message */ }
        throw new Error(message);
      }
      let transferred = false;
      if (response.status !== 204) {
        try {
          const body = (await response.json()) as { transferred?: unknown };
          transferred = body?.transferred === true;
        } catch { /* ignore non-JSON body */ }
      }
      synced = true;
      try { sessionStorage.setItem(sessionMarker, "1"); } catch { /* optional storage */ }
      try { localStorage.removeItem(marker); } catch { /* optional storage */ }
      return transferred;
    })
    .finally(() => { pending = undefined; });
  return pending;
}
