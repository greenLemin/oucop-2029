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
        export function bucket() {
          return undefined;
        }
        export function isOwner(user) {
          return user?.admin === true;
        }
        export async function requireOwner(request) {
          const user = await requireApiUser(request);
          if (!isOwner(user)) throw new FinalsError("This action is only available to the owner.", 403);
          return user;
        }
        export const config = new Proxy({}, {
          get(_target, prop) {
            return globalThis.__verifyGuestImportConfig?.[prop];
          },
        });
        export class FinalsError extends Error {
          constructor(message, status = 400, headers = undefined) {
            super(message);
            this.status = status;
            this.headers = headers;
          }
        }
        export function isFinalsError(error) {
          return error instanceof FinalsError;
        }
        export function assertSameOrigin() {}
        export async function requireApiUser() {
          const user = globalThis.__verifyGuestImportUser;
          if (!user) throw new FinalsError("Sign in to continue.", 401);
          return user;
        }
        export function json(value, status = 200) {
          return Response.json(value, { status, headers: { "Cache-Control": "private, no-store" } });
        }
        export function errorResponse(error) {
          if (isFinalsError(error)) {
            const response = json({ error: error.message }, error.status);
            for (const [name, value] of Object.entries(error.headers ?? {})) response.headers.set(name, value);
            return response;
          }
          return json({ error: "This request couldn't be completed. Please try again." }, 503);
        }
      `,
    };
  }
  return nextLoad(url, context);
}
