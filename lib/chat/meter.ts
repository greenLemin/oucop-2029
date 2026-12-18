import { countRequest } from "./runtime";
import { AsyncLocalStorage } from "node:async_hooks";
// A CLI probe has no request scope. The HTTP handler always attaches one,
// including for the continued work behind a streaming response.
export const meter = new AsyncLocalStorage<
  <T>(kind: string, call: () => Promise<T>) => Promise<T>
>();
export function measured<T>(kind: string, call: () => Promise<T>) {
  countRequest();
  const run = meter.getStore();
  return run ? run(kind, call) : call();
}
