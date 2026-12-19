import { AsyncLocalStorage } from "node:async_hooks";

export type WaitUntilFn = (promise: Promise<unknown>) => void;

const WAIT_UNTIL_SYMBOL = Symbol.for("oucop.waitUntilStore");
type WaitUntilGlobal = typeof globalThis & {
  [WAIT_UNTIL_SYMBOL]?: AsyncLocalStorage<WaitUntilFn>;
};

const waitUntilStore = ((globalThis as WaitUntilGlobal)[WAIT_UNTIL_SYMBOL] ??=
  new AsyncLocalStorage<WaitUntilFn>());

export const CLEANUP_TIMEOUT_MS = 2_000;

export function runWithWaitUntil<T>(waitUntilFn: WaitUntilFn, fn: () => T): T {
  return waitUntilStore.run(waitUntilFn, fn);
}

export function runWithExecutionContext<T>(
  ctx: Pick<ExecutionContext, "waitUntil"> | undefined,
  fn: () => T,
): T {
  if (!ctx?.waitUntil) return fn();
  return waitUntilStore.run((promise) => ctx.waitUntil(promise), fn);
}

export function waitUntil<T>(promise: Promise<T>): Promise<T> {
  const register = waitUntilStore.getStore();
  if (register) {
    try {
      register(
        promise.then(
          () => undefined,
          () => undefined,
        ),
      );
    } catch {
      // Safe no-op fallback outside a Worker request context.
    }
  }
  return promise;
}

export async function withCleanupTimeout<T>(
  task: Promise<T>,
  timeoutMs = CLEANUP_TIMEOUT_MS,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const safeTask = task.catch(() => undefined);
  try {
    return await Promise.race([
      safeTask,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Register the raw cleanup promise with the Worker execution context so the
 * runtime waits for it to settle, while bounding how long the response path
 * awaits that cleanup. Registering the timeout wrapper instead would let the
 * Worker terminate the underlying RPC as soon as the wrapper resolves.
 */
export async function settleCleanup<T>(
  task: Promise<T>,
  timeoutMs = CLEANUP_TIMEOUT_MS,
): Promise<T | undefined> {
  waitUntil(task);
  return withCleanupTimeout(task, timeoutMs);
}
