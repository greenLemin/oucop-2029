import { AsyncLocalStorage } from "node:async_hooks";

const executionContext = new AsyncLocalStorage<ExecutionContext>();

export function runWithExecutionContext<T>(
  ctx: ExecutionContext,
  fn: () => T,
): T {
  return executionContext.run(ctx, fn);
}

export function waitUntil(promise: Promise<unknown>): void {
  const safe = promise.catch(() => {});
  const ctx = executionContext.getStore();
  if (ctx) {
    ctx.waitUntil(safe);
  }
}
