import assert from "node:assert/strict";
import { registerHooks } from "node:module";

registerHooks({
  resolve(id, context, next) {
    if (id === "cloudflare:workers")
      return {
        url: "data:text/javascript,export const env = {};",
        shortCircuit: true,
      };
    return next(id, context);
  },
});
const { completeWithOu, OuError } = await import("../lib/finals/ou-provider");
const request = {
  model: "fixture",
  system: "test",
  content: "test",
  maxTokens: 20,
};
for (const [kind, error, signal] of [
  ["connection", new Error("internal error; reference = fixture")],
  ["connection", new TypeError("network failure")],
  ["timeout", new DOMException("timed out", "TimeoutError")],
  ["cancelled", new Error("cancelled"), AbortSignal.abort()],
] as const) {
  await assert.rejects(
    completeWithOu(request, "fixture", 1000, {
      signal,
      fetcher: async () => {
        throw error;
      },
    }),
    (e: unknown) =>
      e instanceof OuError && e.kind === kind && Boolean(e.correlationId),
  );
}
console.log(
  "Worker connection, timeout and cancellation classification passed.",
);
