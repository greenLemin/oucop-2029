import { AsyncLocalStorage } from "node:async_hooks";

export type MeterContext = {
  measure: <T>(kind: string, call: () => Promise<T>) => Promise<T>;
  retainLease: () => () => Promise<void>;
};

// A CLI probe has no request scope. The HTTP handler always attaches one,
// including for the continued work behind a streaming response.
export const meter = new AsyncLocalStorage<MeterContext>();

export function measured<T>(kind: string, call: () => Promise<T>) {
  const store = meter.getStore();
  return store ? store.measure(kind, call) : call();
}

export function retainProviderLease(): () => Promise<void> {
  const store = meter.getStore();
  return store ? store.retainLease() : async () => {};
}
