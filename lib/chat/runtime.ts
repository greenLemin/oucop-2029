import { AsyncLocalStorage } from "node:async_hooks";

// Each streaming request owns its budget. Keep capacity for saving the response
// and releasing the thread even when optional work consumes the allowance.
export const chatRuntime = new AsyncLocalStorage<{
  requests: number;
  finishing: boolean;
  waitUntil: (task: Promise<unknown>) => void;
}>();

export function countRequest() {
  const runtime = chatRuntime.getStore();
  if (!runtime) return;
  if (!runtime.finishing && runtime.requests >= 42)
    throw Error("chat_request_budget");
  runtime.requests++;
}
