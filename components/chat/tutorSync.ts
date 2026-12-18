// Only attempt a transfer after a student has saved a Tutor chat or skill on this device.
// The server authenticates the signed guest cookie and the current account.
import { classifyHttpStatus, GuestSyncError } from "@/lib/finals/guest-sync";

const marker = "p2-tutor-sync";
let pending: Promise<void> | undefined;

export function hasPendingGuestTutorSync(): boolean {
  try { return Boolean(localStorage.getItem(marker)); } catch { return false; }
}

export function noteGuestTutorActivity() {
  try { localStorage.setItem(marker, "pending"); } catch { /* optional storage */ }
}

export function clearPendingGuestTutorSync() {
  try { localStorage.removeItem(marker); } catch { /* optional storage */ }
}

export async function syncGuestTutor(): Promise<boolean> {
  if (!hasPendingGuestTutorSync()) return false;
  pending ??= fetch("/api/finals/tutor-import", { method: "POST" })
    .then((response) => {
      if (!response.ok) {
        const kind = classifyHttpStatus(response.status);
        const message = kind === "transient"
          ? "Tutor chats could not sync right now. Your copy is still saved on this device — retry sync in a moment."
          : "Saved Tutor chats on this device could not be moved to your account. Export a backup or remove device data to clear this notice.";
        throw new GuestSyncError(kind, message, response.status);
      }
      clearPendingGuestTutorSync();
    })
    .finally(() => { pending = undefined; });
  await pending;
  return true;
}
