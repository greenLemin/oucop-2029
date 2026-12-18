// Only attempt a transfer after a guest has actually saved a chat or skill.
// The server authenticates the signed guest cookie and the current account.
const marker = "p2-tutor-sync";
let pending: Promise<void> | undefined;

export function noteGuestTutorActivity() {
  try { localStorage.setItem(marker, "pending"); } catch { /* optional storage */ }
}

export async function syncGuestTutor() {
  try { if (!localStorage.getItem(marker)) return; } catch { return; }
  pending ??= fetch("/api/finals/tutor-import", { method: "POST" })
    .then((response) => {
      if (!response.ok) throw new Error("Guest Tutor chats couldn’t sync. Reload to try again.");
      localStorage.removeItem(marker);
    })
    .finally(() => { pending = undefined; });
  return pending;
}
