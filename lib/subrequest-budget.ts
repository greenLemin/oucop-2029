import { AsyncLocalStorage } from "node:async_hooks";

export const SUBREQUEST_TARGET = 48;
export const SUBREQUEST_LIMIT = 50;
export const HEARTBEAT_MIN_MS = 15_000;
export const REPLAY_MIN_MS = 250;
export const CANCELLATION_RESERVE = 12;
export const CANCELLATION_MAX_LATENCY_MS = 15_000;
export const TURN_TIMEOUT_MS = 120_000;
export const POST_STREAM_SAVE_SUBREQUESTS = 1;
export const INDEX_HISTORY_SUBREQUESTS = 4;
export const POST_STREAM_RESERVE =
  POST_STREAM_SAVE_SUBREQUESTS + INDEX_HISTORY_SUBREQUESTS;
export const MAIN_TURN_RESERVE = POST_STREAM_RESERVE + 1;

/**
 * Schedules a combined pending-save/cancellation poll using every subrequest
 * still available above the post-stream cleanup reserve. Available polls are
 * spaced at least 15s apart (at most 8 checks across the 120s turn timeout) and
 * never further apart than CANCELLATION_MAX_LATENCY_MS so cancellation stays
 * responsive even when budget is scarce, while stopping before the reserve.
 */
export function heartbeatDelayMs(input: {
  elapsedMs: number;
  available: number;
  ticks: number;
}): number | undefined {
  if (!Number.isFinite(input.available)) return HEARTBEAT_MIN_MS;
  if (input.available <= 0) return undefined;
  const timeLeft = Math.max(1, TURN_TIMEOUT_MS - input.elapsedMs);
  const spread = Math.max(HEARTBEAT_MIN_MS, Math.ceil(timeLeft / input.available));
  if (input.ticks < 4 && input.available > 1) {
    const remainingPolls = input.available - 1;
    const afterTime = Math.max(1, timeLeft - HEARTBEAT_MIN_MS);
    if (Math.ceil(afterTime / remainingPolls) <= CANCELLATION_MAX_LATENCY_MS)
      return HEARTBEAT_MIN_MS;
  }
  return Math.min(spread, CANCELLATION_MAX_LATENCY_MS);
}

/**
 * Paces replayRun polls across the remaining turn timeout using the available
 * subrequest budget. Keeps the first two polls at 250ms when budget permits so
 * fast runs complete quickly, falls back to 250ms outside a budget context, and
 * returns undefined once the budget is exhausted.
 */
export function replayDelayMs(input: {
  elapsedMs: number;
  available: number;
  polls: number;
}): number | undefined {
  if (!Number.isFinite(input.available)) return REPLAY_MIN_MS;
  if (input.available <= 0) return undefined;
  if (input.polls < 2 && input.available > 2) return REPLAY_MIN_MS;
  const timeLeft = Math.max(1, TURN_TIMEOUT_MS - input.elapsedMs);
  return Math.max(REPLAY_MIN_MS, Math.ceil(timeLeft / input.available));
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
const multipartProxyCache = new WeakMap<object, object>();
const meteredBucketMethods = new Set([
  "get",
  "head",
  "put",
  "delete",
  "list",
  "createMultipartUpload",
]);
const meteredMultipartMethods = new Set(["uploadPart", "complete", "abort"]);

function meteredMultipart<T extends object>(upload: T): T {
  const existing = multipartProxyCache.get(upload);
  if (existing) return existing as T;
  const proxy = new Proxy(upload, {
    get(target, property) {
      const member = Reflect.get(target, property, target);
      if (
        typeof property === "string" &&
        meteredMultipartMethods.has(property) &&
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
  multipartProxyCache.set(upload, proxy);
  return proxy;
}

export function meteredBucket<T extends object>(value: T): T {
  const existing = bucketProxyCache.get(value);
  if (existing) return existing as T;
  const proxy = new Proxy(value, {
    get(target, property) {
      const member = Reflect.get(target, property, target);
      if (
        typeof property === "string" &&
        typeof member === "function"
      ) {
        if (property === "resumeMultipartUpload") {
          return (...args: unknown[]) => {
            const result = Reflect.apply(
              member as (...values: unknown[]) => unknown,
              target,
              args,
            );
            if (result && typeof (result as PromiseLike<unknown>).then === "function")
              return (result as Promise<object>).then((upload) => meteredMultipart(upload));
            if (result && typeof result === "object") return meteredMultipart(result);
            return result;
          };
        }
        if (meteredBucketMethods.has(property)) {
          return (...args: unknown[]) => {
            trackSubrequest();
            const result = Reflect.apply(
              member as (...values: unknown[]) => unknown,
              target,
              args,
            );
            if (property === "createMultipartUpload") {
              if (result && typeof (result as PromiseLike<unknown>).then === "function")
                return (result as Promise<object>).then((upload) => meteredMultipart(upload));
              if (result && typeof result === "object") return meteredMultipart(result);
            }
            return result;
          };
        }
        return member.bind(target);
      }
      return member;
    },
  });
  bucketProxyCache.set(value, proxy);
  return proxy;
}
