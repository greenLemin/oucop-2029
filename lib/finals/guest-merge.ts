import { STUDY_DB_NAME } from "./study-db";

export const BLOCKED_STORAGE_KEY = "p2-finals-guest-import-blocked-v1";
export const GUEST_DATA_MARKER_KEY = "p2-finals-guest-data-v1";
export const ACCOUNT_ATTEMPT_ID_MAP_KEY = "p2-finals-guest-attempt-map-v1";
export const GUEST_MERGE_LOCK_NAME = "p2-finals-guest-merge-lock";
export const GUEST_MERGE_LOCK_STORAGE_KEY = "p2-finals-guest-merge-lock-v1";
export const GUEST_DB_NAME = "p2-finals-guest-v1";
export { STUDY_DB_NAME };
export const BLOCKED_TTL_MS = 24 * 60 * 60 * 1000;
export const ACCOUNT_ATTEMPT_ID_MAP_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_AUTO_RETRIES = 3;
export const GUEST_MERGE_COMPLETE_EVENT = "p2-finals-guest-merge-complete";

export type GuestMergeCategory = "attempts" | "study" | "ai";

export type GuestMergeEventDetail = {
  courses?: string[];
  categories: GuestMergeCategory[];
};

export function dispatchGuestMergeComplete(
  detail: GuestMergeEventDetail,
  target: Pick<EventTarget, "dispatchEvent"> | null = typeof window !== "undefined" ? window : null,
): boolean {
  if (!target) return false;
  const categories = [...new Set(detail.categories)];
  const normalized: GuestMergeEventDetail = {
    ...(detail.courses !== undefined
      ? { courses: [...new Set(detail.courses.filter((course) => typeof course === "string" && course.length > 0))] }
      : {}),
    categories,
  };
  return target.dispatchEvent(new CustomEvent<GuestMergeEventDetail>(GUEST_MERGE_COMPLETE_EVENT, { detail: normalized }));
}

export function shouldRefreshForGuestMerge(
  event: Event,
  course: string,
  relevantCategories: readonly GuestMergeCategory[],
): boolean {
  if (!course) return false;
  const detail = (event as CustomEvent<Partial<GuestMergeEventDetail> | undefined>).detail;
  if (!detail || typeof detail !== "object") return true;
  if (Array.isArray(detail.courses) && !detail.courses.includes(course)) return false;
  if (Array.isArray(detail.categories) && !detail.categories.some((category) => relevantCategories.includes(category))) {
    return false;
  }
  return true;
}

const PERMANENT_HTTP_STATUSES = new Set([400, 403, 404, 409, 413, 422]);
const RETRY_COOLDOWNS_MS = [1_000, 4_000, 16_000];
const MAX_RETRY_COOLDOWN_MS = 30_000;
const CLOCK_SKEW_GRACE_MS = 60_000;

export type MergeErrorKind = "transient" | "permanent";

export type GuestMergeBannerMode = "hidden" | "error" | "notice" | "status" | "syncing";

export type GuestMergeBannerAction = "retry" | "export" | "remove";

export type GuestMergeBannerActionVariant = "primary" | "secondary" | "link";

export type GuestMergeBannerActionSpec = {
  id: GuestMergeBannerAction;
  variant: GuestMergeBannerActionVariant;
};

export type GuestMergeBannerInput = {
  error: string;
  errorKind: MergeErrorKind | null;
  status: string;
  pending: number;
  unimportableCount: number;
};

export type GuestMergeBannerState = {
  mode: GuestMergeBannerMode;
  role: "alert" | "status" | null;
  actions: readonly GuestMergeBannerActionSpec[];
};

const TRANSIENT_ERROR_ACTIONS: readonly GuestMergeBannerActionSpec[] = [
  { id: "retry", variant: "primary" },
  { id: "export", variant: "secondary" },
  { id: "remove", variant: "link" },
];

const PERMANENT_ERROR_ACTIONS: readonly GuestMergeBannerActionSpec[] = [
  { id: "export", variant: "primary" },
  { id: "retry", variant: "secondary" },
  { id: "remove", variant: "link" },
];

const NOTICE_ACTIONS: readonly GuestMergeBannerActionSpec[] = [
  { id: "export", variant: "primary" },
  { id: "remove", variant: "link" },
];

export function resolveGuestMergeBannerState(input: GuestMergeBannerInput): GuestMergeBannerState {
  if (input.error) {
    return {
      mode: "error",
      role: "alert",
      actions: input.errorKind === "permanent" ? PERMANENT_ERROR_ACTIONS : TRANSIENT_ERROR_ACTIONS,
    };
  }
  if (input.status && input.unimportableCount > 0) {
    return {
      mode: "notice",
      role: "status",
      actions: NOTICE_ACTIONS,
    };
  }
  if (input.status) {
    return {
      mode: "status",
      role: "status",
      actions: [],
    };
  }
  if (input.pending > 0) {
    return {
      mode: "syncing",
      role: "status",
      actions: [],
    };
  }
  return {
    mode: "hidden",
    role: null,
    actions: [],
  };
}

export class TransientMergeError extends Error {
  readonly kind = "transient" as const;
  readonly status?: number;
  readonly retryAfterMs?: number;

  constructor(message: string, status?: number, retryAfterMs?: number) {
    super(message);
    this.name = "TransientMergeError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export class PermanentMergeError extends Error {
  readonly kind = "permanent" as const;
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "PermanentMergeError";
    this.status = status;
  }
}

export function nowMs(): number {
  return Date.now();
}

export function isPermanentHttpStatus(status: number): boolean {
  return PERMANENT_HTTP_STATUSES.has(status);
}

export function parseRetryAfterMs(
  headers: Pick<Headers, "get"> | null | undefined,
  now: number = nowMs(),
): number | undefined {
  const raw = headers?.get("retry-after")?.trim();
  if (!raw) return undefined;
  if (/^\d+$/.test(raw)) {
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(MAX_RETRY_COOLDOWN_MS, seconds * 1_000);
    }
  }
  const parsedDate = Date.parse(raw);
  if (Number.isFinite(parsedDate)) {
    return Math.min(MAX_RETRY_COOLDOWN_MS, Math.max(0, parsedDate - now));
  }
  return undefined;
}

export function isRetryableConflict(
  status: number,
  headers?: Pick<Headers, "get"> | null,
): boolean {
  return status === 409 && parseRetryAfterMs(headers) !== undefined;
}

export function classifyHttpStatus(
  status: number,
  headers?: Pick<Headers, "get"> | null,
): MergeErrorKind {
  if (isRetryableConflict(status, headers)) return "transient";
  return isPermanentHttpStatus(status) ? "permanent" : "transient";
}

export function computeRetryCooldownMs(attemptIndex: number): number {
  const safeIndex = Math.max(0, Math.floor(attemptIndex));
  if (safeIndex < RETRY_COOLDOWNS_MS.length) return RETRY_COOLDOWNS_MS[safeIndex];
  return Math.min(MAX_RETRY_COOLDOWN_MS, 1_000 * 4 ** safeIndex);
}

export function computeRetryDelayMs(attemptIndex: number, retryAfterMs?: number): number {
  const backoffMs = computeRetryCooldownMs(attemptIndex);
  if (retryAfterMs === undefined || !Number.isFinite(retryAfterMs)) return backoffMs;
  const boundedRetryAfter = Math.min(MAX_RETRY_COOLDOWN_MS, Math.max(0, Math.round(retryAfterMs)));
  return Math.max(backoffMs, boundedRetryAfter);
}

export type RetrySchedulerTimers = {
  setTimeout: (fn: () => void, delayMs: number) => number;
  clearTimeout: (id: number) => void;
  now?: () => number;
};

export type GuestMergeRetryScheduler = {
  cancel(): void;
  reset(): void;
  scheduleAfterFailure(retryAfterMs?: number): number | null;
  scheduleOnOnline(): number | null;
  dispose(): void;
  getState(): {
    needsRetry: boolean;
    retries: number;
    nextRetryAt: number;
    hasTimer: boolean;
    disposed: boolean;
  };
};

export function createGuestMergeRetryScheduler(
  onRetry: () => void,
  options?: {
    isRunning?: () => boolean;
    maxRetries?: number;
    timers?: RetrySchedulerTimers;
  },
): GuestMergeRetryScheduler {
  const isRunning = options?.isRunning ?? (() => false);
  const maxRetries = options?.maxRetries ?? MAX_AUTO_RETRIES;
  const setTimer = options?.timers?.setTimeout ?? ((fn, ms) => window.setTimeout(fn, ms));
  const clearTimer = options?.timers?.clearTimeout ?? ((id) => window.clearTimeout(id));
  const getNow = options?.timers?.now ?? nowMs;

  let needsRetry = false;
  let retries = 0;
  let nextRetryAt = 0;
  let timerId: number | null = null;
  let disposed = false;

  const cancel = () => {
    if (timerId !== null) {
      clearTimer(timerId);
      timerId = null;
    }
  };

  const reset = () => {
    cancel();
    needsRetry = false;
    retries = 0;
    nextRetryAt = 0;
  };

  const armTimer = (delayMs: number): number | null => {
    if (disposed || !needsRetry || retries >= maxRetries) return null;
    cancel();
    const safeDelay = Math.max(0, delayMs);
    timerId = setTimer(() => {
      timerId = null;
      if (disposed || !needsRetry || isRunning() || retries >= maxRetries) return;
      retries += 1;
      onRetry();
    }, safeDelay);
    return safeDelay;
  };

  const scheduleAfterFailure = (retryAfterMs?: number): number | null => {
    needsRetry = true;
    const delayMs = computeRetryDelayMs(retries, retryAfterMs);
    nextRetryAt = getNow() + delayMs;
    return armTimer(delayMs);
  };

  const scheduleOnOnline = (): number | null => {
    if (disposed || !needsRetry || isRunning() || retries >= maxRetries) return null;
    const remaining = Math.max(0, nextRetryAt - getNow());
    return armTimer(remaining);
  };

  const dispose = () => {
    disposed = true;
    cancel();
  };

  return {
    cancel,
    reset,
    scheduleAfterFailure,
    scheduleOnOnline,
    dispose,
    getState: () => ({
      needsRetry,
      retries,
      nextRetryAt,
      hasTimer: timerId !== null,
      disposed,
    }),
  };
}

export type FingerprintItem = { id: string; updatedAt: number };

export type MergeFingerprintInput = {
  attempts: FingerprintItem[];
  drills: FingerprintItem[];
  aiArtifacts: FingerprintItem[];
  aiAttempts: FingerprintItem[];
  drafts: FingerprintItem[];
  chats: FingerprintItem[];
  study?: FingerprintItem[];
  tutorSync?: boolean;
};

function sortFingerprintTuples(items: FingerprintItem[]): Array<[string, number]> {
  return items
    .map(({ id, updatedAt }): [string, number] => [id, updatedAt])
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

export function computeMergeFingerprint(input: MergeFingerprintInput): string {
  return JSON.stringify({
    attempts: sortFingerprintTuples(input.attempts),
    drills: sortFingerprintTuples(input.drills),
    aiArtifacts: sortFingerprintTuples(input.aiArtifacts),
    aiAttempts: sortFingerprintTuples(input.aiAttempts),
    drafts: sortFingerprintTuples(input.drafts),
    chats: sortFingerprintTuples(input.chats),
    study: sortFingerprintTuples(input.study ?? []),
    tutorSync: input.tutorSync === true,
  }).slice(0, 200_000);
}

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function defaultStorage(): StorageLike | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function readBlockedFingerprint(
  storage: StorageLike | null = defaultStorage(),
  now: number = Date.now(),
): string | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(BLOCKED_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof (parsed as { fingerprint?: unknown }).fingerprint !== "string" ||
      typeof (parsed as { blockedAt?: unknown }).blockedAt !== "number" ||
      !Number.isFinite((parsed as { blockedAt: number }).blockedAt)
    ) {
      storage.removeItem(BLOCKED_STORAGE_KEY);
      return null;
    }
    const { fingerprint, blockedAt } = parsed as { fingerprint: string; blockedAt: number };
    if (now - blockedAt >= BLOCKED_TTL_MS || blockedAt > now + CLOCK_SKEW_GRACE_MS) {
      storage.removeItem(BLOCKED_STORAGE_KEY);
      return null;
    }
    return fingerprint;
  } catch {
    try {
      storage.removeItem(BLOCKED_STORAGE_KEY);
    } catch {
      // ignore storage errors
    }
    return null;
  }
}

export function writeBlockedFingerprint(
  fingerprint: string,
  storage: StorageLike | null = defaultStorage(),
  now: number = Date.now(),
): void {
  if (!storage || !fingerprint) return;
  try {
    storage.setItem(BLOCKED_STORAGE_KEY, JSON.stringify({ fingerprint, blockedAt: now }));
  } catch {
    // ignore storage errors
  }
}

export function clearBlockedFingerprint(storage: StorageLike | null = defaultStorage()): void {
  if (!storage) return;
  try {
    storage.removeItem(BLOCKED_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

export type LocalGuestDataMarker = "present" | "empty" | "unknown";

export function readLocalGuestDataMarker(storage: StorageLike | null = defaultStorage()): LocalGuestDataMarker {
  if (!storage) return "unknown";
  try {
    const raw = storage.getItem(GUEST_DATA_MARKER_KEY);
    if (raw === "1") return "present";
    if (raw === "0") return "empty";
    return "unknown";
  } catch {
    return "unknown";
  }
}

export function markLocalGuestDataPresent(storage: StorageLike | null = defaultStorage()): void {
  if (!storage) return;
  try {
    storage.setItem(GUEST_DATA_MARKER_KEY, "1");
  } catch {
    // ignore storage errors
  }
}

export function markLocalGuestDataEmpty(storage: StorageLike | null = defaultStorage()): void {
  if (!storage) return;
  try {
    storage.setItem(GUEST_DATA_MARKER_KEY, "0");
  } catch {
    // ignore storage errors
  }
}

export type GuestDataProbeOptions = {
  hasTutorMarker?: boolean;
  storage?: StorageLike | null;
  indexedDB?: Pick<IDBFactory, "databases"> | null;
  now?: number;
};

/**
 * Lightweight probe to decide whether `lib/finals/guest-store` needs to be
 * dynamically imported on signed-in routes.
 *
 * - Returns `true` immediately when the guest tutor sync marker, a blocked
 *   merge fingerprint, or the localStorage presence marker is set.
 * - Short-circuits to `false` once a merge verified local storage was empty
 *   (the marker is set back to present by guest-scoped writers).
 * - Uses `indexedDB.databases()` when available to check for `p2-finals-guest-v1`
 *   or `finals-study-v1` without opening or creating any database, conservatively
 *   treating an unknown marker with either database present as candidate guest data.
 * - Falls back to the localStorage presence marker on browsers that do not
 *   implement `indexedDB.databases()` (older Safari/Firefox), defaulting to
 *   `true` when unknown so pre-existing guest data is never silently skipped.
 */
export async function mightHaveLocalGuestData(options: GuestDataProbeOptions = {}): Promise<boolean> {
  if (options.hasTutorMarker) return true;
  const storage = options.storage !== undefined ? options.storage : defaultStorage();
  if (readBlockedFingerprint(storage, options.now) !== null) return true;
  const marker = readLocalGuestDataMarker(storage);
  if (marker === "present") return true;
  if (marker === "empty") return false;

  const idb = options.indexedDB !== undefined
    ? options.indexedDB
    : (typeof indexedDB !== "undefined" ? indexedDB : null);
  if (!idb) return false;

  if (typeof idb.databases === "function") {
    try {
      const databases = await idb.databases();
      return databases.some((db) => db.name === GUEST_DB_NAME || db.name === STUDY_DB_NAME);
    } catch {
      return true;
    }
  }

  return true;
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  if (!segment || !/^[A-Za-z0-9_-]+$/.test(segment)) return null;
  try {
    const padded = segment.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (segment.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function isGuestDraftContinuationExpired(continuation: string | undefined, now: number = Date.now()): boolean {
  if (!continuation) return false;
  const parts = continuation.split(".");
  if (parts.length !== 2) return false;
  const payload = decodeBase64UrlJson(parts[0]);
  if (!payload) return false;
  const expiresAt = payload.expiresAt;
  return typeof expiresAt === "number" && Number.isFinite(expiresAt) && now >= expiresAt;
}

export type MergeJsonResult<T> =
  | { kind: "ok"; data: T }
  | { kind: "permanent"; status: number; message: string }
  | { kind: "transient"; status?: number; message: string; retryAfterMs?: number };

export type MergeJsonMessages = {
  networkError: string;
  unreadableJson: string;
  fallbackError: string;
  suffix?: string;
};

export async function postMergeJson<T>(
  url: string,
  body: unknown,
  messages: MergeJsonMessages,
  fetchImpl: typeof fetch = fetch,
): Promise<MergeJsonResult<T>> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    return { kind: "transient", message: messages.networkError };
  }

  let parsed: unknown = null;
  let jsonReadable = true;
  try {
    parsed = await response.json();
  } catch {
    jsonReadable = false;
  }

  if (!response.ok) {
    const detail =
      parsed && typeof parsed === "object" && "error" in parsed && typeof (parsed as { error?: unknown }).error === "string"
        ? (parsed as { error: string }).error
        : messages.fallbackError;
    const message = messages.suffix ? `${detail} ${messages.suffix}` : detail;
    if (classifyHttpStatus(response.status, response.headers) === "permanent") {
      return { kind: "permanent", status: response.status, message };
    }
    const retryAfterMs = parseRetryAfterMs(response.headers);
    return retryAfterMs !== undefined
      ? { kind: "transient", status: response.status, message, retryAfterMs }
      : { kind: "transient", status: response.status, message };
  }

  if (!jsonReadable) {
    return { kind: "transient", status: response.status, message: messages.unreadableJson };
  }

  return { kind: "ok", data: parsed as T };
}

export function toAttemptIdMap(
  input?: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): ReadonlyMap<string, string> {
  if (!input) return new Map();
  if (input instanceof Map) return input;
  const map = new Map<string, string>();
  for (const [sourceId, targetId] of Object.entries(input)) {
    if (sourceId && targetId && sourceId !== targetId) {
      map.set(sourceId, targetId);
    }
  }
  return map;
}

export function extractAttemptIdFromHref(href: string | undefined): string | null {
  if (!href) return null;
  const hashIndex = href.indexOf("#");
  const withoutHash = hashIndex === -1 ? href : href.slice(0, hashIndex);
  const queryIndex = withoutHash.indexOf("?");
  if (queryIndex === -1) return null;
  const query = withoutHash.slice(queryIndex + 1);
  for (const part of query.split("&")) {
    if (!part.startsWith("attempt=")) continue;
    const raw = part.slice("attempt=".length);
    if (!raw) continue;
    try {
      return decodeURIComponent(raw);
    } catch {
      return null;
    }
  }
  return null;
}

export function remapAttemptHref(
  href: string | undefined,
  attemptIdMap: ReadonlyMap<string, string>,
): string | undefined {
  if (!href || !attemptIdMap.size) return href;
  const hashIndex = href.indexOf("#");
  const withoutHash = hashIndex === -1 ? href : href.slice(0, hashIndex);
  const queryIndex = withoutHash.indexOf("?");
  if (queryIndex === -1) return href;
  const base = withoutHash.slice(0, queryIndex);
  const query = withoutHash.slice(queryIndex + 1);
  const hash = hashIndex === -1 ? "" : href.slice(hashIndex);
  let changed = false;
  const rewrittenParts = query.split("&").map((part) => {
    if (!part.startsWith("attempt=")) return part;
    const raw = part.slice("attempt=".length);
    if (!raw) return part;
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return part;
    }
    const mapped = attemptIdMap.get(decoded);
    if (!mapped || mapped === decoded) return part;
    changed = true;
    return "attempt=" + encodeURIComponent(mapped);
  });
  if (!changed) return href;
  return `${base}?${rewrittenParts.join("&")}${hash}`;
}

export function extractTutorChatAttemptIds(
  chat: { messages: ReadonlyArray<{ explanation?: { attemptId: string } }> },
): string[] {
  const ids = new Set<string>();
  for (const message of chat.messages) {
    if (message.explanation?.attemptId) ids.add(message.explanation.attemptId);
  }
  return [...ids];
}

export function remapGuestTutorChat<
  T extends { messages: ReadonlyArray<{ explanation?: { attemptId: string; qid: string } }> },
>(chat: T, attemptIdMap: ReadonlyMap<string, string>): T {
  if (!attemptIdMap.size) return chat;
  let changed = false;
  const messages = chat.messages.map((message) => {
    const attemptId = message.explanation?.attemptId;
    if (!attemptId) return message;
    const mapped = attemptIdMap.get(attemptId);
    if (!mapped || mapped === attemptId) return message;
    changed = true;
    return {
      ...message,
      explanation: { ...message.explanation!, attemptId: mapped },
    };
  });
  return changed ? { ...chat, messages } : chat;
}

const MAX_ACCOUNT_MAP_ACCOUNTS = 5;
const MAX_ACCOUNT_MAP_ENTRIES = 200;

type StoredAccountAttemptMapEntry = {
  updatedAt: number;
  entries: Array<[string, string]>;
};

type StoredAccountAttemptMapEnvelope = {
  accounts: Record<string, StoredAccountAttemptMapEntry>;
};

function readAccountAttemptMapEnvelope(
  storage: StorageLike | null,
  now: number,
): StoredAccountAttemptMapEnvelope {
  if (!storage) return { accounts: {} };
  try {
    const raw = storage.getItem(ACCOUNT_ATTEMPT_ID_MAP_KEY);
    if (!raw) return { accounts: {} };
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || !("accounts" in parsed)) {
      storage.removeItem(ACCOUNT_ATTEMPT_ID_MAP_KEY);
      return { accounts: {} };
    }
    const rawAccounts = (parsed as { accounts?: unknown }).accounts;
    if (!rawAccounts || typeof rawAccounts !== "object" || Array.isArray(rawAccounts)) {
      storage.removeItem(ACCOUNT_ATTEMPT_ID_MAP_KEY);
      return { accounts: {} };
    }
    const accounts: Record<string, StoredAccountAttemptMapEntry> = {};
    for (const [accountId, value] of Object.entries(rawAccounts as Record<string, unknown>)) {
      if (!accountId || !value || typeof value !== "object" || Array.isArray(value)) continue;
      const updatedAt = (value as { updatedAt?: unknown }).updatedAt;
      const entries = (value as { entries?: unknown }).entries;
      if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt) || !Array.isArray(entries)) continue;
      if (now - updatedAt >= ACCOUNT_ATTEMPT_ID_MAP_TTL_MS || updatedAt > now + CLOCK_SKEW_GRACE_MS) continue;
      const cleanEntries: Array<[string, string]> = [];
      for (const pair of entries) {
        if (
          Array.isArray(pair) &&
          pair.length === 2 &&
          typeof pair[0] === "string" &&
          typeof pair[1] === "string" &&
          pair[0].length > 0 &&
          pair[1].length > 0 &&
          pair[0] !== pair[1]
        ) {
          cleanEntries.push([pair[0], pair[1]]);
        }
      }
      if (cleanEntries.length) {
        accounts[accountId] = { updatedAt, entries: cleanEntries.slice(-MAX_ACCOUNT_MAP_ENTRIES) };
      }
    }
    return { accounts };
  } catch {
    try {
      storage.removeItem(ACCOUNT_ATTEMPT_ID_MAP_KEY);
    } catch {
      // ignore storage errors
    }
    return { accounts: {} };
  }
}

export function readAccountAttemptIdMap(
  userId: string | null | undefined,
  storage: StorageLike | null = defaultStorage(),
  now: number = Date.now(),
): Map<string, string> {
  if (!userId || !storage) return new Map();
  const envelope = readAccountAttemptMapEnvelope(storage, now);
  const record = envelope.accounts[userId];
  return record ? new Map(record.entries) : new Map();
}

export function writeAccountAttemptIdMap(
  userId: string | null | undefined,
  additions: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
  storage: StorageLike | null = defaultStorage(),
  now: number = Date.now(),
): void {
  if (!userId || !storage) return;
  const incoming = toAttemptIdMap(additions);
  if (!incoming.size) return;
  try {
    const envelope = readAccountAttemptMapEnvelope(storage, now);
    const merged = new Map<string, string>(envelope.accounts[userId]?.entries ?? []);
    for (const [sourceId, targetId] of incoming) {
      merged.delete(sourceId);
      merged.set(sourceId, targetId);
    }
    const entries = [...merged.entries()].slice(-MAX_ACCOUNT_MAP_ENTRIES);
    envelope.accounts[userId] = { updatedAt: now, entries };
    const sortedAccounts = Object.entries(envelope.accounts)
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      .slice(0, MAX_ACCOUNT_MAP_ACCOUNTS);
    storage.setItem(
      ACCOUNT_ATTEMPT_ID_MAP_KEY,
      JSON.stringify({ accounts: Object.fromEntries(sortedAccounts) }),
    );
  } catch {
    // ignore storage errors
  }
}

export function clearAccountAttemptIdMap(
  userId?: string | null,
  storage: StorageLike | null = defaultStorage(),
  now: number = Date.now(),
): void {
  if (!storage) return;
  try {
    if (!userId) {
      storage.removeItem(ACCOUNT_ATTEMPT_ID_MAP_KEY);
      return;
    }
    const envelope = readAccountAttemptMapEnvelope(storage, now);
    if (!(userId in envelope.accounts)) return;
    delete envelope.accounts[userId];
    if (Object.keys(envelope.accounts).length === 0) {
      storage.removeItem(ACCOUNT_ATTEMPT_ID_MAP_KEY);
    } else {
      storage.setItem(ACCOUNT_ATTEMPT_ID_MAP_KEY, JSON.stringify(envelope));
    }
  } catch {
    // ignore storage errors
  }
}

export type WebLocksLike = {
  request<T>(
    name: string,
    options: { mode?: "exclusive" | "shared" },
    callback: () => Promise<T> | T,
  ): Promise<T>;
};

export type GuestMergeLockOptions = {
  locks?: WebLocksLike | null;
  storage?: StorageLike | null;
  leaseTtlMs?: number;
  pollMs?: number;
  waitTimeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  ownerId?: string;
};

export type GuestMergeLockResult<T> =
  | { acquired: true; value: T; mechanism: "web-locks" | "local-storage" | "direct" }
  | { acquired: false; mechanism: "local-storage" };

const DEFAULT_LOCK_LEASE_TTL_MS = 30_000;
const DEFAULT_LOCK_POLL_MS = 120;
const DEFAULT_LOCK_WAIT_TIMEOUT_MS = 30_000;

let activeGuestMergeCount = 0;

function readStorageLease(
  storage: StorageLike | null,
  now: number,
): { owner: string; expiresAt: number } | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(GUEST_MERGE_LOCK_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof (parsed as { owner?: unknown }).owner !== "string" ||
      typeof (parsed as { expiresAt?: unknown }).expiresAt !== "number" ||
      !Number.isFinite((parsed as { expiresAt: number }).expiresAt)
    ) {
      return null;
    }
    const lease = parsed as { owner: string; expiresAt: number };
    if (!lease.owner || lease.expiresAt <= now) return null;
    return lease;
  } catch {
    return null;
  }
}

export function isGuestMergeActive(
  storage: StorageLike | null = defaultStorage(),
  now: number = Date.now(),
): boolean {
  if (activeGuestMergeCount > 0) return true;
  return readStorageLease(storage, now) !== null;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function makeLockOwnerId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `lock-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export async function withGuestMergeLock<T>(
  fn: () => Promise<T>,
  options: GuestMergeLockOptions = {},
): Promise<GuestMergeLockResult<T>> {
  const locks = options.locks !== undefined
    ? options.locks
    : (typeof navigator !== "undefined" && "locks" in navigator
      ? (navigator.locks as unknown as WebLocksLike | null)
      : null);

  if (locks && typeof locks.request === "function") {
    let enteredCallback = false;
    try {
      const value = await locks.request(GUEST_MERGE_LOCK_NAME, { mode: "exclusive" }, async () => {
        enteredCallback = true;
        activeGuestMergeCount += 1;
        try {
          return await fn();
        } finally {
          activeGuestMergeCount = Math.max(0, activeGuestMergeCount - 1);
        }
      });
      return { acquired: true, value, mechanism: "web-locks" };
    } catch (error) {
      if (enteredCallback) throw error;
      // Fall back to localStorage lease when Web Locks is unavailable or blocked in this context.
    }
  }

  const storage = options.storage !== undefined ? options.storage : defaultStorage();
  if (!storage) {
    activeGuestMergeCount += 1;
    try {
      return { acquired: true, value: await fn(), mechanism: "direct" };
    } finally {
      activeGuestMergeCount = Math.max(0, activeGuestMergeCount - 1);
    }
  }

  const leaseTtlMs = Math.max(200, options.leaseTtlMs ?? DEFAULT_LOCK_LEASE_TTL_MS);
  const pollMs = Math.max(5, options.pollMs ?? DEFAULT_LOCK_POLL_MS);
  const waitTimeoutMs = Math.max(0, options.waitTimeoutMs ?? DEFAULT_LOCK_WAIT_TIMEOUT_MS);
  const getNow = options.now ?? nowMs;
  const sleep = options.sleep ?? defaultSleep;
  const owner = options.ownerId ?? makeLockOwnerId();
  const deadline = getNow() + waitTimeoutMs;

  let acquired = false;
  while (!acquired) {
    const currentNow = getNow();
    const existing = readStorageLease(storage, currentNow);
    if (!existing || existing.owner === owner) {
      try {
        storage.setItem(GUEST_MERGE_LOCK_STORAGE_KEY, JSON.stringify({ owner, expiresAt: currentNow + leaseTtlMs }));
        const confirmed = readStorageLease(storage, currentNow);
        if (confirmed?.owner === owner) {
          acquired = true;
          break;
        }
      } catch {
        // Storage write unavailable (e.g. quota/private mode): run directly without blocking.
        activeGuestMergeCount += 1;
        try {
          return { acquired: true, value: await fn(), mechanism: "direct" };
        } finally {
          activeGuestMergeCount = Math.max(0, activeGuestMergeCount - 1);
        }
      }
    }
    if (currentNow >= deadline) {
      return { acquired: false, mechanism: "local-storage" };
    }
    await sleep(Math.min(pollMs, Math.max(1, deadline - currentNow)));
  }

  const renewIntervalMs = Math.max(50, Math.floor(leaseTtlMs / 3));
  const heartbeat = setInterval(() => {
    try {
      const currentNow = getNow();
      const current = readStorageLease(storage, currentNow);
      if (!current || current.owner === owner) {
        storage.setItem(GUEST_MERGE_LOCK_STORAGE_KEY, JSON.stringify({ owner, expiresAt: currentNow + leaseTtlMs }));
      }
    } catch {
      // ignore storage errors
    }
  }, renewIntervalMs);

  activeGuestMergeCount += 1;
  try {
    const value = await fn();
    return { acquired: true, value, mechanism: "local-storage" };
  } finally {
    activeGuestMergeCount = Math.max(0, activeGuestMergeCount - 1);
    clearInterval(heartbeat);
    try {
      const current = readStorageLease(storage, getNow());
      if (current?.owner === owner) {
        storage.removeItem(GUEST_MERGE_LOCK_STORAGE_KEY);
      }
    } catch {
      // ignore storage errors
    }
  }
}

export type PendingGuestAttemptsProbeOptions = {
  storage?: StorageLike | null;
  indexedDB?: Pick<IDBFactory, "open"> & Partial<Pick<IDBFactory, "databases">> | null;
};

/**
 * Lightweight read-only check for whether `p2-finals-guest-v1` currently stores
 * any unimported guest attempts. Never creates an empty database on browsers
 * where `p2-finals-guest-v1` does not yet exist.
 */
export async function hasPendingGuestAttempts(
  options: PendingGuestAttemptsProbeOptions = {},
): Promise<boolean> {
  const storage = options.storage !== undefined ? options.storage : defaultStorage();
  if (readLocalGuestDataMarker(storage) === "empty") return false;

  const idb = options.indexedDB !== undefined
    ? options.indexedDB
    : (typeof indexedDB !== "undefined" ? indexedDB : null);
  if (!idb) return false;

  if (typeof idb.databases === "function") {
    try {
      const databases = await idb.databases();
      if (!databases.some((db) => db.name === GUEST_DB_NAME)) return false;
    } catch {
      // Fall through to read-only open check.
    }
  }

  if (typeof idb.open !== "function") return false;

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let openReq: IDBOpenDBRequest;
    try {
      openReq = idb.open(GUEST_DB_NAME);
    } catch {
      finish(false);
      return;
    }
    openReq.onupgradeneeded = () => {
      // Database did not exist yet; abort upgrade so we do not create an empty v1 schema.
      try {
        openReq.transaction?.abort();
      } catch {
        // ignore abort errors
      }
      finish(false);
    };
    openReq.onerror = () => finish(false);
    openReq.onblocked = () => finish(true);
    openReq.onsuccess = () => {
      const db = openReq.result;
      try {
        if (!db.objectStoreNames.contains("attempts")) {
          db.close();
          finish(false);
          return;
        }
        const tx = db.transaction("attempts", "readonly");
        const store = tx.objectStore("attempts");
        if (typeof store.count === "function") {
          const countReq = store.count();
          countReq.onsuccess = () => finish((countReq.result ?? 0) > 0);
          countReq.onerror = () => finish(false);
        } else {
          const allReq = store.getAll();
          allReq.onsuccess = () => finish(Array.isArray(allReq.result) && allReq.result.length > 0);
          allReq.onerror = () => finish(false);
        }
        tx.oncomplete = () => { db.close(); };
        tx.onerror = () => { db.close(); finish(false); };
        tx.onabort = () => { db.close(); finish(false); };
      } catch {
        try { db.close(); } catch { /* ignore */ }
        finish(false);
      }
    };
  });
}
