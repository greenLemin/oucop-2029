import { AsyncLocalStorage } from "node:async_hooks";

type WaitUntil = (promise: Promise<unknown>) => void;

// Propagate Cloudflare ExecutionContext.waitUntil into request scope so
// background post-stream tasks survive SSE closure. Never share across requests.
const waitUntilContext = new AsyncLocalStorage<WaitUntil | undefined>();

export function runWithWaitUntil<T>(
  schedule: WaitUntil | undefined,
  run: () => T,
): T {
  return waitUntilContext.run(schedule, run);
}

export function waitUntil(promise: Promise<unknown>): void {
  const safe = promise.catch(() => {});
  const schedule = waitUntilContext.getStore();
  if (schedule) {
    schedule(safe);
  } else {
    void safe;
  }
}
