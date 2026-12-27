export async function load(url, context, nextLoad) {
  if (url.endsWith("/lib/finals/db.ts")) {
    return {
      shortCircuit: true,
      format: "module",
      source: `
        export function db() {
          const mock = globalThis.__verifyGuestImportDb;
          if (!mock) throw new Error("Unexpected database call");
          return mock;
        }
        export const config = {};
        export class FinalsError extends Error {
          constructor(message, status = 400) {
            super(message);
            this.status = status;
          }
        }
        export function isFinalsError(error) {
          return error instanceof FinalsError;
        }
      `,
    };
  }
  return nextLoad(url, context);
}
