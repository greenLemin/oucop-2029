import type { LeaseOwner, ProviderProgress } from "./custom-types";

export const CLIENT_TAB_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const TAB_ID_STORAGE_KEY = "oucop-finals-tab-id";

let fallbackTabId: string | undefined;

export function normalizeClientTabId(clientTabId?: string): string | undefined {
  if (!clientTabId) return undefined;
  const trimmed = clientTabId.trim();
  return CLIENT_TAB_ID_PATTERN.test(trimmed) ? trimmed : undefined;
}

export function encodeLeaseToken(
  clientTabId?: string,
  token = crypto.randomUUID(),
): string {
  const normalized = normalizeClientTabId(clientTabId);
  return normalized ? `${normalized}:${token}` : token;
}

export function leaseOwnerFromToken(
  leaseToken: string | null | undefined,
  clientTabId?: string,
): LeaseOwner {
  const normalized = normalizeClientTabId(clientTabId);
  if (!normalized || !leaseToken) return "other";
  const separator = leaseToken.indexOf(":");
  if (separator <= 0) return "other";
  return leaseToken.slice(0, separator) === normalized ? "self" : "other";
}

export function getClientTabId(): string {
  if (typeof window !== "undefined") {
    try {
      const existing = normalizeClientTabId(
        window.sessionStorage.getItem(TAB_ID_STORAGE_KEY) ?? undefined,
      );
      if (existing) return existing;
      const created = crypto.randomUUID();
      window.sessionStorage.setItem(TAB_ID_STORAGE_KEY, created);
      return created;
    } catch {
      // Fall back to an in-memory per-tab ID when sessionStorage is unavailable.
    }
  }
  return (fallbackTabId ??= crypto.randomUUID());
}

export function buildProgressPercent(
  readyCount: number,
  total: number,
): number {
  if (!Number.isFinite(total) || total <= 0) return 0;
  return Math.min(
    100,
    Math.max(0, Math.round((Math.max(0, readyCount) / total) * 100)),
  );
}

export function formatElapsedTime(elapsedSeconds: number): string {
  const safe = Math.max(
    0,
    Math.floor(Number.isFinite(elapsedSeconds) ? elapsedSeconds : 0),
  );
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

const providerStageLabels: Record<string, string> = {
  "course-proposal": "Drafting questions from course slides",
  "knowledge-proposal": "Drafting general knowledge questions",
  "course-verification": "Checking questions against course evidence",
  "knowledge-verification": "Verifying answers",
  builder: "Writing questions",
};

export function formatProviderProgress(
  progress?: ProviderProgress,
  stage?: "drafting" | "verifying" | "ready",
): string {
  if (progress && progress.attempts > 0) {
    const label = providerStageLabels[progress.stage] ?? "Writing questions";
    const limit = progress.limit > 0 ? progress.limit : undefined;
    return limit
      ? `${label} (attempt ${progress.attempts} of ${limit})`
      : `${label} (attempt ${progress.attempts})`;
  }
  if (stage === "verifying")
    return "Checking questions against course evidence";
  if (stage === "drafting") return "Drafting questions from course slides";
  if (stage === "ready") return "Ready";
  return "Building your exam";
}
