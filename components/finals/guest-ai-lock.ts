import {
  isProviderRetryPause,
  type LeaseOwner,
} from "@/lib/finals/custom-types";
import type { GuestAIRecord } from "@/lib/finals/guest-store";

export const GUEST_OBSERVER_POLL_MS = 1_250;

type BuildSummary = {
  status?: string;
  pause?: { kind?: string; retryAt?: number };
};

export function isObservableGuestDraft(
  row: GuestAIRecord | undefined,
): row is GuestAIRecord {
  if (!row || row.manualPause || !row.continuation) return false;
  const build =
    row.build && typeof row.build === "object"
      ? (row.build as BuildSummary)
      : undefined;
  if (row.status === "ready" || build?.status === "ready") return false;
  if (row.status === "paused") {
    return isProviderRetryPause(
      build?.pause as Parameters<typeof isProviderRetryPause>[0],
    );
  }
  return row.status === "building";
}

export async function observeGuestDraftOnce(options: {
  syncRow: () => Promise<GuestAIRecord | undefined>;
  setError: (message: string) => void;
  setLeaseStatus: (owner: LeaseOwner | null) => void;
  wait: (ms: number) => Promise<void>;
  pollMs?: number;
}): Promise<GuestAIRecord | undefined> {
  const latest = await options.syncRow();
  if (!isObservableGuestDraft(latest)) return undefined;
  options.setError("");
  options.setLeaseStatus("other");
  await options.wait(options.pollMs ?? GUEST_OBSERVER_POLL_MS);
  return latest;
}

export type WebLockManagerLike = {
  request: (
    name: string,
    options: { mode: "exclusive"; ifAvailable: true },
    callback: (lock: unknown | null) => Promise<void> | void,
  ) => Promise<void>;
};

export async function runWithGuestBuildLock(options: {
  locks: WebLockManagerLike;
  lockName: string;
  signal: AbortSignal;
  isStopped: () => boolean;
  run: () => Promise<void>;
  syncRow: () => Promise<GuestAIRecord | undefined>;
  setError: (message: string) => void;
  setLeaseStatus: (owner: LeaseOwner | null) => void;
  wait: (ms: number) => Promise<void>;
  pollMs?: number;
}): Promise<void> {
  const {
    locks,
    lockName,
    signal,
    isStopped,
    run,
    syncRow,
    setError,
    setLeaseStatus,
    wait,
    pollMs,
  } = options;
  while (!isStopped() && !signal.aborted) {
    let acquired = false;
    await locks.request(
      lockName,
      { mode: "exclusive", ifAvailable: true },
      async (lock) => {
        if (!lock) return;
        acquired = true;
        if (isStopped() || signal.aborted) return;
        setLeaseStatus(null);
        await run();
      },
    );
    if (acquired || isStopped() || signal.aborted) break;
    const observed = await observeGuestDraftOnce({
      syncRow,
      setError,
      setLeaseStatus,
      wait,
      pollMs,
    });
    if (!observed) break;
  }
}
