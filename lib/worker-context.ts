import { AsyncLocalStorage } from "node:async_hooks";

type WaitUntil = (promise: Promise<unknown>) => void;

const executionContext = new AsyncLocalStorage<WaitUntil>();

export function withExecutionContext<T>(
  ctx: Pick<ExecutionContext, "waitUntil">,
  fn: () => T,
): T {
  return executionContext.run((promise) => ctx.waitUntil(promise), fn);
}

export function waitUntil(promise: Promise<unknown>): void {
  const schedule = executionContext.getStore();
  if (schedule) {
    schedule(promise);
  } else {
    void promise.catch(() => {});
  }
}
