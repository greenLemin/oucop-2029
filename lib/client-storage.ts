export type StorageCategory =
  | "account_continuity"
  | "guest_state"
  | "device_ui_preference";

export type StorageAreaName = "localStorage" | "sessionStorage";

export type StorageKeyEntry = {
  id: string;
  area: StorageAreaName;
  category: StorageCategory;
  match: "exact" | "prefix";
  key: string;
  description: string;
};

export const CHAT_DRAFT_STORAGE_PREFIX = "p2.chat.drafts.";
export const CHAT_ACTIVE_RUN_STORAGE_PREFIX = "p2.chat.active-run.v1:";
export const CHAT_QUIZ_STORAGE_PREFIX = "p2.quiz.";
export const CHAT_UPLOAD_STORAGE_PREFIX = "p2-chat-upload:";
export const GUEST_MERGE_BLOCKED_STORAGE_KEY = "p2-finals-guest-import-blocked-v1";
export const TUTOR_SYNC_CHECKED_STORAGE_KEY = "p2-tutor-sync-checked";
export const EXAM_STRUCK_STORAGE_PREFIX = "exam-struck:";
export const EXAM_SCRATCHPAD_STORAGE_PREFIX = "exam-scratchpad:";
export const EXAM_HIGHLIGHTS_STORAGE_PREFIX = "exam-highlights:";
export const EXAM_DRAFT_STORAGE_PREFIX = "exam-draft-queue:";

/**
 * Canonical classification of every browser storage key used by P2 Finals.
 *
 * - `account_continuity`: Account-scoped continuity state (drafts, quiz answers,
 *   upload resume IDs, exam scratchpad/strikethroughs/highlights, per-user guest
 *   import block & tutor sync session flags). Cleared on explicit sign-out
 *   (including legacy unscoped keys).
 * - `guest_state`: Guest local data presence markers. Preserved on sign-out so
 *   unimported local guest practice in IndexedDB (`p2-finals-guest-v1` and
 *   `finals-study-v1`) is not lost during an auth outage or sign-out.
 * - `device_ui_preference`: Non-sensitive device/accessibility preferences and
 *   ephemeral tab identifiers. Preserved across sign-out.
 */
export const CLIENT_STORAGE_REGISTRY: readonly StorageKeyEntry[] = [
  // Account continuity state — cleared on explicit sign-out (current scoped + legacy unscoped)
  {
    id: "chat-drafts",
    area: "sessionStorage",
    category: "account_continuity",
    match: "prefix",
    key: CHAT_DRAFT_STORAGE_PREFIX,
    description: "Unsent Study Chat / Course Tutor composer drafts",
  },
  {
    id: "chat-active-runs",
    area: "sessionStorage",
    category: "account_continuity",
    match: "prefix",
    key: CHAT_ACTIVE_RUN_STORAGE_PREFIX,
    description: "Active Study Chat / Course Tutor run replay metadata",
  },
  {
    id: "guest-merge-blocked-legacy",
    area: "localStorage",
    category: "account_continuity",
    match: "exact",
    key: GUEST_MERGE_BLOCKED_STORAGE_KEY,
    description: "Legacy unscoped 24-hour guest import block marker",
  },
  {
    id: "guest-merge-blocked-scoped",
    area: "localStorage",
    category: "account_continuity",
    match: "prefix",
    key: `${GUEST_MERGE_BLOCKED_STORAGE_KEY}:`,
    description: "Per-user 24-hour guest import block marker",
  },
  {
    id: "tutor-sync-checked-legacy",
    area: "sessionStorage",
    category: "account_continuity",
    match: "exact",
    key: TUTOR_SYNC_CHECKED_STORAGE_KEY,
    description: "Legacy unscoped guest tutor sync session check flag",
  },
  {
    id: "tutor-sync-checked-scoped",
    area: "sessionStorage",
    category: "account_continuity",
    match: "prefix",
    key: `${TUTOR_SYNC_CHECKED_STORAGE_KEY}:`,
    description: "Per-user guest tutor sync session check flag",
  },
  {
    id: "chat-quiz-answers",
    area: "localStorage",
    category: "account_continuity",
    match: "prefix",
    key: CHAT_QUIZ_STORAGE_PREFIX,
    description: "In-progress Study Chat quiz answer selections",
  },
  {
    id: "chat-multipart-uploads",
    area: "localStorage",
    category: "account_continuity",
    match: "prefix",
    key: CHAT_UPLOAD_STORAGE_PREFIX,
    description: "Resumable multipart chat attachment upload IDs",
  },
  {
    id: "exam-struck-options",
    area: "sessionStorage",
    category: "account_continuity",
    match: "prefix",
    key: EXAM_STRUCK_STORAGE_PREFIX,
    description: "Exam answer choice strikethroughs",
  },
  {
    id: "exam-scratchpad",
    area: "sessionStorage",
    category: "account_continuity",
    match: "prefix",
    key: EXAM_SCRATCHPAD_STORAGE_PREFIX,
    description: "Exam per-question scratchpad notes",
  },
  {
    id: "exam-stem-highlights",
    area: "sessionStorage",
    category: "account_continuity",
    match: "prefix",
    key: EXAM_HIGHLIGHTS_STORAGE_PREFIX,
    description: "Exam question stem text highlights",
  },
  {
    id: "exam-draft-queue",
    area: "sessionStorage",
    category: "account_continuity",
    match: "prefix",
    key: EXAM_DRAFT_STORAGE_PREFIX,
    description: "Pending exam save queue mutations and written drafts",
  },

  // Guest state — preserved across sign-out
  {
    id: "guest-data-marker",
    area: "localStorage",
    category: "guest_state",
    match: "exact",
    key: "p2-finals-guest-data-v1",
    description: "Presence marker for local guest IndexedDB data",
  },
  {
    id: "guest-tutor-sync-marker",
    area: "localStorage",
    category: "guest_state",
    match: "exact",
    key: "p2-tutor-sync",
    description: "Pending guest Tutor chat import marker",
  },

  // Device UI preferences & ephemeral browser identifiers — preserved across sign-out
  {
    id: "appearance-theme",
    area: "localStorage",
    category: "device_ui_preference",
    match: "exact",
    key: "p2-finals-appearance",
    description: "Device appearance theme (system/light/dark)",
  },
  {
    id: "exam-shortcuts",
    area: "localStorage",
    category: "device_ui_preference",
    match: "exact",
    key: "p2-finals-exam-shortcuts",
    description: "Device exam keyboard shortcut preference",
  },
  {
    id: "exam-timer-hidden",
    area: "localStorage",
    category: "device_ui_preference",
    match: "exact",
    key: "p2-finals-exam-timer-hidden",
    description: "Device exam timer visibility preference",
  },
  {
    id: "bookshelf-course-view",
    area: "localStorage",
    category: "device_ui_preference",
    match: "exact",
    key: "p2-finals-course-view",
    description: "Bookshelf grid/list view preference",
  },
  {
    id: "review-batch-size",
    area: "localStorage",
    category: "device_ui_preference",
    match: "exact",
    key: "oucop-finals-review-batch-size",
    description: "Review queue batch size preference",
  },
  {
    id: "speech-rate",
    area: "localStorage",
    category: "device_ui_preference",
    match: "exact",
    key: "oucop-finals-speech-rate",
    description: "Study Desk read-aloud speech rate preference",
  },
  {
    id: "speech-auto-read",
    area: "localStorage",
    category: "device_ui_preference",
    match: "exact",
    key: "oucop-finals-speech-auto-read",
    description: "Study Desk read-aloud auto-read preference",
  },
  {
    id: "client-tab-id",
    area: "sessionStorage",
    category: "device_ui_preference",
    match: "exact",
    key: "oucop-finals-tab-id",
    description: "Ephemeral per-tab lease identifier",
  },
] as const;

/**
 * Normalizes an opaque Supabase userId UUID (or null/undefined for guest)
 * into a safe storage namespace segment. Never pass email addresses or PII.
 */
export function normalizeStorageScope(userId?: string | null): string {
  const trimmed = typeof userId === "string" ? userId.trim() : "";
  return trimmed.length > 0 ? trimmed : "guest";
}

export function chatDraftStorageKey(
  courseId: string | undefined,
  userId?: string | null,
): string {
  return `${CHAT_DRAFT_STORAGE_PREFIX}${normalizeStorageScope(userId)}.${courseId ?? "standalone"}`;
}

export function chatQuizStorageKey(
  threadId: string,
  userId?: string | null,
): string {
  return `${CHAT_QUIZ_STORAGE_PREFIX}${normalizeStorageScope(userId)}.${threadId}`;
}

export function chatUploadScopePrefix(userId?: string | null): string {
  return `${CHAT_UPLOAD_STORAGE_PREFIX}${normalizeStorageScope(userId)}:`;
}

export function chatUploadStorageKey(
  threadId: string,
  file: { name: string; size: number; lastModified: number },
  userId?: string | null,
): string {
  return `${chatUploadScopePrefix(userId)}${JSON.stringify([
    threadId,
    file.name,
    file.size,
    file.lastModified,
  ])}`;
}

export function guestMergeBlockedKey(userId?: string | null): string {
  const trimmed = typeof userId === "string" ? userId.trim() : "";
  return trimmed
    ? `${GUEST_MERGE_BLOCKED_STORAGE_KEY}:${trimmed}`
    : GUEST_MERGE_BLOCKED_STORAGE_KEY;
}

export function tutorSyncCheckedKey(userId?: string | null): string {
  const trimmed = typeof userId === "string" ? userId.trim() : "";
  return trimmed
    ? `${TUTOR_SYNC_CHECKED_STORAGE_KEY}:${trimmed}`
    : TUTOR_SYNC_CHECKED_STORAGE_KEY;
}

export function examStruckStorageKey(
  attemptId: string,
  userId?: string | null,
): string {
  return userId !== undefined
    ? `${EXAM_STRUCK_STORAGE_PREFIX}${normalizeStorageScope(userId)}:${attemptId}`
    : `${EXAM_STRUCK_STORAGE_PREFIX}${attemptId}`;
}

export function examScratchpadStorageKey(
  attemptId: string,
  userId?: string | null,
): string {
  return userId !== undefined
    ? `${EXAM_SCRATCHPAD_STORAGE_PREFIX}${normalizeStorageScope(userId)}:${attemptId}`
    : `${EXAM_SCRATCHPAD_STORAGE_PREFIX}${attemptId}`;
}

export function examHighlightsStorageKey(
  attemptId: string,
  userId?: string | null,
): string {
  return userId !== undefined
    ? `${EXAM_HIGHLIGHTS_STORAGE_PREFIX}${normalizeStorageScope(userId)}:${attemptId}`
    : `${EXAM_HIGHLIGHTS_STORAGE_PREFIX}${attemptId}`;
}

export function classifyStorageKey(
  area: StorageAreaName,
  key: string,
): StorageCategory | null {
  for (const entry of CLIENT_STORAGE_REGISTRY) {
    if (entry.area !== area) continue;
    if (entry.match === "exact" && key === entry.key) {
      return entry.category;
    }
    if (entry.match === "prefix" && key.startsWith(entry.key)) {
      return entry.category;
    }
  }
  return null;
}

const ACCOUNT_CONTINUITY_LOCAL_PREFIXES = [
  `${GUEST_MERGE_BLOCKED_STORAGE_KEY}:`,
  CHAT_QUIZ_STORAGE_PREFIX,
  CHAT_UPLOAD_STORAGE_PREFIX,
] as const;

const ACCOUNT_CONTINUITY_SESSION_PREFIXES = [
  CHAT_DRAFT_STORAGE_PREFIX,
  CHAT_ACTIVE_RUN_STORAGE_PREFIX,
  `${TUTOR_SYNC_CHECKED_STORAGE_KEY}:`,
  EXAM_STRUCK_STORAGE_PREFIX,
  EXAM_SCRATCHPAD_STORAGE_PREFIX,
  EXAM_HIGHLIGHTS_STORAGE_PREFIX,
  EXAM_DRAFT_STORAGE_PREFIX,
] as const;

export function isAccountContinuityKey(
  area: StorageAreaName,
  key: string,
): boolean {
  if (area === "localStorage") {
    if (key === GUEST_MERGE_BLOCKED_STORAGE_KEY) return true;
    return ACCOUNT_CONTINUITY_LOCAL_PREFIXES.some((prefix) =>
      key.startsWith(prefix),
    );
  }
  if (key === TUTOR_SYNC_CHECKED_STORAGE_KEY) return true;
  return ACCOUNT_CONTINUITY_SESSION_PREFIXES.some((prefix) =>
    key.startsWith(prefix),
  );
}

export type StorageClearTarget = {
  readonly length?: number;
  key?: (index: number) => string | null;
  removeItem: (key: string) => void;
};

function readStorageKeys(storage: StorageClearTarget): string[] {
  const keys: string[] = [];
  if (typeof storage.key === "function" && typeof storage.length === "number") {
    for (let i = 0; i < storage.length; i += 1) {
      const k = storage.key(i);
      if (typeof k === "string") keys.push(k);
    }
    return keys;
  }
  return Object.keys(storage);
}

function clearAreaContinuityKeys(
  area: StorageAreaName,
  storage: StorageClearTarget | null | undefined,
): string[] {
  if (!storage) return [];
  const removed: string[] = [];
  try {
    const keys = readStorageKeys(storage);
    for (const key of keys) {
      if (!isAccountContinuityKey(area, key)) continue;
      try {
        storage.removeItem(key);
        removed.push(key);
      } catch {
        // Ignore individual key removal errors so sign-out never fails.
      }
    }
  } catch {
    // Ignore storage enumeration or privacy/security errors.
  }
  return removed;
}

function safeBrowserStorage(
  area: StorageAreaName,
): StorageClearTarget | null {
  try {
    if (typeof window === "undefined") return null;
    return area === "localStorage"
      ? window.localStorage
      : window.sessionStorage;
  } catch {
    return null;
  }
}

/**
 * Removes all account continuity keys (both user-scoped and legacy unscoped)
 * from `localStorage` and `sessionStorage` during explicit sign-out.
 *
 * Preserves device UI preferences, guest state markers, and guest IndexedDB
 * databases. Never throws even if browser storage is blocked or full.
 */
export function clearAccountContinuityStorage(options?: {
  localStorage?: StorageClearTarget | null;
  sessionStorage?: StorageClearTarget | null;
}): { removedLocal: string[]; removedSession: string[] } {
  const local =
    options && "localStorage" in options
      ? options.localStorage
      : safeBrowserStorage("localStorage");
  const session =
    options && "sessionStorage" in options
      ? options.sessionStorage
      : safeBrowserStorage("sessionStorage");

  return {
    removedLocal: clearAreaContinuityKeys("localStorage", local),
    removedSession: clearAreaContinuityKeys("sessionStorage", session),
  };
}
