export const BLOCKED_STORAGE_KEY = "p2-finals-guest-import-blocked-v1";
export const BLOCKED_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_AUTO_RETRIES = 3;

const PERMANENT_HTTP_STATUSES = new Set([400, 403, 404, 409, 413, 422]);
const RETRY_COOLDOWNS_MS = [1_000, 4_000, 16_000];
const MAX_RETRY_COOLDOWN_MS = 30_000;
const CLOCK_SKEW_GRACE_MS = 60_000;

export type MergeErrorKind = "transient" | "permanent";

export class TransientMergeError extends Error {
  readonly kind = "transient" as const;
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "TransientMergeError";
    this.status = status;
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

export function classifyMergeError(error: unknown): MergeErrorKind {
  return error instanceof PermanentMergeError ? "permanent" : "transient";
}

export function nowMs(): number {
  return Date.now();
}

export function isPermanentHttpStatus(status: number): boolean {
  return PERMANENT_HTTP_STATUSES.has(status);
}

export function isTransientHttpStatus(status: number): boolean {
  if (status === 408 || status === 429) return true;
  if (status >= 500 && status <= 599) return true;
  return status >= 400 && !PERMANENT_HTTP_STATUSES.has(status);
}

export function classifyHttpStatus(status: number): MergeErrorKind {
  return isPermanentHttpStatus(status) ? "permanent" : "transient";
}

export function computeRetryCooldownMs(attemptIndex: number): number {
  const safeIndex = Math.max(0, Math.floor(attemptIndex));
  if (safeIndex < RETRY_COOLDOWNS_MS.length)
    return RETRY_COOLDOWNS_MS[safeIndex];
  return Math.min(MAX_RETRY_COOLDOWN_MS, 1_000 * 4 ** safeIndex);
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

function sortFingerprintTuples(
  items: FingerprintItem[],
): Array<[string, number]> {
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
    const { fingerprint, blockedAt } = parsed as {
      fingerprint: string;
      blockedAt: number;
    };
    if (
      now - blockedAt >= BLOCKED_TTL_MS ||
      blockedAt > now + CLOCK_SKEW_GRACE_MS
    ) {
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
    storage.setItem(
      BLOCKED_STORAGE_KEY,
      JSON.stringify({ fingerprint, blockedAt: now }),
    );
  } catch {
    // ignore storage errors
  }
}

export function clearBlockedFingerprint(
  storage: StorageLike | null = defaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.removeItem(BLOCKED_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  if (!segment || !/^[A-Za-z0-9_-]+$/.test(segment)) return null;
  try {
    const padded =
      segment.replace(/-/g, "+").replace(/_/g, "/") +
      "=".repeat((4 - (segment.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const parsed = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    ) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function isGuestDraftContinuationExpired(
  continuation: string | undefined,
  now: number = Date.now(),
): boolean {
  if (!continuation) return false;
  const parts = continuation.split(".");
  if (parts.length !== 2) return false;
  const payload = decodeBase64UrlJson(parts[0]);
  if (!payload) return false;
  const expiresAt = payload.expiresAt;
  return (
    typeof expiresAt === "number" &&
    Number.isFinite(expiresAt) &&
    now >= expiresAt
  );
}

export type MergeJsonResult<T> =
  | { kind: "ok"; data: T }
  | { kind: "permanent"; status: number; message: string }
  | { kind: "transient"; status?: number; message: string };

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
      parsed &&
      typeof parsed === "object" &&
      "error" in parsed &&
      typeof (parsed as { error?: unknown }).error === "string"
        ? (parsed as { error: string }).error
        : messages.fallbackError;
    const message = messages.suffix ? `${detail} ${messages.suffix}` : detail;
    if (isPermanentHttpStatus(response.status)) {
      return { kind: "permanent", status: response.status, message };
    }
    return { kind: "transient", status: response.status, message };
  }

  if (!jsonReadable) {
    return {
      kind: "transient",
      status: response.status,
      message: messages.unreadableJson,
    };
  }

  return { kind: "ok", data: parsed as T };
}
