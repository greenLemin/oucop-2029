export async function load(url, context, nextLoad) {
  if (url.endsWith("/lib/finals/db.ts")) {
    return {
      shortCircuit: true,
      format: "module",
      source: "export function db() { throw new Error('Unexpected database call'); } export const config = {}; export class FinalsError extends Error {} export function isFinalsError() { return false; }",
    };
  }
  return nextLoad(url, context);
}
