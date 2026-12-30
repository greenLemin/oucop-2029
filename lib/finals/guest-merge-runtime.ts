import {
  ACCOUNT_ATTEMPT_ID_MAP_KEY,
  ACCOUNT_ATTEMPT_ID_MAP_TTL_MS,
  adjustActiveGuestMergeCount,
  defaultGuestMergeStorage,
  GUEST_MERGE_CLOCK_SKEW_GRACE_MS,
  GUEST_MERGE_LOCK_NAME,
  GUEST_MERGE_LOCK_STORAGE_KEY,
  readGuestMergeStorageLease,
  type StorageLike,
  toAttemptIdMap,
} from "./guest-merge";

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
      if (now - updatedAt >= ACCOUNT_ATTEMPT_ID_MAP_TTL_MS || updatedAt > now + GUEST_MERGE_CLOCK_SKEW_GRACE_MS) continue;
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
  storage: StorageLike | null = defaultGuestMergeStorage(),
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
  storage: StorageLike | null = defaultGuestMergeStorage(),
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
  storage: StorageLike | null = defaultGuestMergeStorage(),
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

function nowMs(): number {
  return Date.now();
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
        adjustActiveGuestMergeCount(1);
        try {
          return await fn();
        } finally {
          adjustActiveGuestMergeCount(-1);
        }
      });
      return { acquired: true, value, mechanism: "web-locks" };
    } catch (error) {
      if (enteredCallback) throw error;
      // Fall back to localStorage lease when Web Locks is unavailable or blocked in this context.
    }
  }

  const storage = options.storage !== undefined ? options.storage : defaultGuestMergeStorage();
  if (!storage) {
    adjustActiveGuestMergeCount(1);
    try {
      return { acquired: true, value: await fn(), mechanism: "direct" };
    } finally {
      adjustActiveGuestMergeCount(-1);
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
    const existing = readGuestMergeStorageLease(storage, currentNow);
    if (!existing || existing.owner === owner) {
      try {
        storage.setItem(GUEST_MERGE_LOCK_STORAGE_KEY, JSON.stringify({ owner, expiresAt: currentNow + leaseTtlMs }));
        const confirmed = readGuestMergeStorageLease(storage, currentNow);
        if (confirmed?.owner === owner) {
          acquired = true;
          break;
        }
      } catch {
        // Storage write unavailable (e.g. quota/private mode): run directly without blocking.
        adjustActiveGuestMergeCount(1);
        try {
          return { acquired: true, value: await fn(), mechanism: "direct" };
        } finally {
          adjustActiveGuestMergeCount(-1);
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
      const current = readGuestMergeStorageLease(storage, currentNow);
      if (!current || current.owner === owner) {
        storage.setItem(GUEST_MERGE_LOCK_STORAGE_KEY, JSON.stringify({ owner, expiresAt: currentNow + leaseTtlMs }));
      }
    } catch {
      // ignore storage errors
    }
  }, renewIntervalMs);

  adjustActiveGuestMergeCount(1);
  try {
    const value = await fn();
    return { acquired: true, value, mechanism: "local-storage" };
  } finally {
    adjustActiveGuestMergeCount(-1);
    clearInterval(heartbeat);
    try {
      const current = readGuestMergeStorageLease(storage, getNow());
      if (current?.owner === owner) {
        storage.removeItem(GUEST_MERGE_LOCK_STORAGE_KEY);
      }
    } catch {
      // ignore storage errors
    }
  }
}
