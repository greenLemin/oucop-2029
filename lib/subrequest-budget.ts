import { AsyncLocalStorage } from "node:async_hooks";

export const SUBREQUEST_TARGET = 48;
export const SUBREQUEST_LIMIT = 50;
export const HEARTBEAT_MIN_MS = 4_500;
export const HEARTBEAT_MAX_MS = 15_000;
export const TURN_TIMEOUT_MS = 120_000;

/**
 * Responsive 4.5s pending-save/cancellation cadence until the request-scoped
 * subrequest budget cannot sustain it through the turn timeout. The first four
 * heartbeats stay at 4.5s when budget exists; later beats stretch up to 15s
 * (or stop) so attachment-heavy and long turns remain below the 50-subrequest
 * Worker cap while reserving subrequests for final save/index cleanup.
 */
export function heartbeatDelayMs(input: {
  elapsedMs: number;
  available: number;
  ticks: number;
}): number | undefined {
  if (!Number.isFinite(input.available)) return HEARTBEAT_MIN_MS;
  if (input.available <= 0) return undefined;
  if (input.ticks < 4) return HEARTBEAT_MIN_MS;
  const timeLeft = Math.max(1, TURN_TIMEOUT_MS - input.elapsedMs);
  const neededAtMin = Math.ceil(timeLeft / HEARTBEAT_MIN_MS);
  if (input.available >= neededAtMin) return HEARTBEAT_MIN_MS;
  return Math.min(
    HEARTBEAT_MAX_MS,
    Math.max(HEARTBEAT_MIN_MS, Math.ceil(timeLeft / input.available)),
  );
}

type Budget = { count: number };

const storage = new AsyncLocalStorage<Budget>();

export function runWithSubrequestBudget<T>(fn: () => T): T {
  return storage.run({ count: 0 }, fn);
}

export function withOrCreateSubrequestBudget<T>(fn: () => T): T {
  return storage.getStore() ? fn() : storage.run({ count: 0 }, fn);
}

export function trackSubrequest(count = 1) {
  const budget = storage.getStore();
  if (budget) budget.count += count;
}

export function subrequestCount() {
  return storage.getStore()?.count ?? 0;
}

export function subrequestBudgetActive() {
  return Boolean(storage.getStore());
}

export function remainingSubrequests(reserve = 0) {
  const budget = storage.getStore();
  if (!budget) return Number.POSITIVE_INFINITY;
  return Math.max(0, SUBREQUEST_TARGET - budget.count - reserve);
}

export function trackedFetch(input: RequestInfo | URL, init?: RequestInit) {
  trackSubrequest();
  return fetch(input, init);
}

const bucketProxyCache = new WeakMap<object, object>();
const meteredBucketMethods = new Set([
  "get",
  "head",
  "put",
  "delete",
  "list",
  "createMultipartUpload",
  "resumeMultipartUpload",
]);

export function meteredBucket<T extends object>(value: T): T {
  const existing = bucketProxyCache.get(value);
  if (existing) return existing as T;
  const proxy = new Proxy(value, {
    get(target, property) {
      const member = Reflect.get(target, property, target);
      if (
        typeof property === "string" &&
        meteredBucketMethods.has(property) &&
        typeof member === "function"
      ) {
        return (...args: unknown[]) => {
          trackSubrequest();
          return Reflect.apply(member as (...values: unknown[]) => unknown, target, args);
        };
      }
      return typeof member === "function" ? member.bind(target) : member;
    },
  });
  bucketProxyCache.set(value, proxy);
  return proxy;
}
