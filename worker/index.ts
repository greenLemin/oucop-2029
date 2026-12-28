import handler from "vinext/server/fetch-handler";
import { AuthClient, type Session } from "@supabase/auth-js";
import { database, normalizeSupabaseBaseUrl, study, supabaseFetch } from "../db";
import { safeRelativeReturnPath } from "../lib/account-links";
import {
  AUTH_OUTAGE_HEADER,
  isAuthOutageError,
  readAuthCookie,
} from "../lib/auth-outage";
import { parseMediaType, readBoundedText } from "../lib/bounded-body";
import { isDryRunEnabled, runStorageGc } from "../lib/storage-gc";
import { runScheduledSchemaParityCheck } from "../lib/schema-parity";
import {
  createStorageGcLogger,
  getErrorName,
  logError,
  logInfo,
  logWarn,
} from "../lib/observability/logger";
import {
  getRequestId,
  REQUEST_ID_HEADER,
  resolveRequestId,
  runWithCronTelemetry,
  runWithExecutionContext,
  runWithRequestSignal,
  runWithRequestTelemetry,
  sanitizeCfRay,
} from "../lib/worker-context";
import { runWithCatalogRequestScope } from "../lib/finals/catalog";
import { runWithSubrequestBudget } from "../lib/subrequest-budget";

const MAX_SIGNIN_BODY_BYTES = 8_192;

const APP_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "media-src 'self' blob:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

function isObservedRequestPath(pathname: string): boolean {
  return (
    pathname === "/signin" ||
    pathname === "/signout" ||
    pathname === "/api" ||
    pathname.startsWith("/api/")
  );
}

function withSecurityHeaders(response: Response, requestId?: string): Response {
  if (response.status === 101) return response;
  const headers = new Headers(response.headers);
  if (!headers.has("Content-Security-Policy")) {
    headers.set("Content-Security-Policy", APP_CONTENT_SECURITY_POLICY);
  }
  if (!headers.has("X-Content-Type-Options")) {
    headers.set("X-Content-Type-Options", "nosniff");
  }
  if (!headers.has("X-Frame-Options")) {
    headers.set("X-Frame-Options", "DENY");
  }
  if (!headers.has("Referrer-Policy")) {
    headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  }
  const activeRequestId = requestId ?? getRequestId();
  if (activeRequestId) {
    headers.set(REQUEST_ID_HEADER, activeRequestId);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function sessionCookies(headers: Headers, session?: Session) {
  for (const [key, value, ttl] of [
    ["access", session?.access_token, session?.expires_in],
    ["refresh", session?.refresh_token, 2592000],
  ] as const)
    headers.append(
      "Set-Cookie",
      `oucop_${key}=${value || ""}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${value ? ttl : 0}`,
    );
}

function loginForm(message = "", status = 200) {
  return new Response(
    `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in · OUCOP 2029</title><style>body{font:16px system-ui;color:#202935;background:#f6f5f2}main{max-width:360px;margin:10vh auto;padding:2rem;background:white;border-radius:16px}input,button{box-sizing:border-box;width:100%;font:inherit;padding:.8rem;margin:.5rem 0 1rem;border:1px solid #ccc;border-radius:8px}button{background:#782c37;color:white;cursor:pointer}button+button{background:white;color:#782c37}a{color:#782c37;display:inline-flex;align-items:center;min-height:2.75rem}</style>
<main><small>OUCOP 2029</small><h1>Sign in</h1><p>${message}</p><form method="post"><label>Email<input required name="email" type="email" autocomplete="email"></label><label>Password<input required name="password" type="password" minlength="8" autocomplete="current-password"></label><button name="action" value="login">Sign in</button><button name="action" value="create">Create account</button></form><a href="/">Continue as guest</a></main></html>`,
    {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
      },
    },
  );
}

const worker = {
  async fetch(request: Request, env: Cloudflare.Env, ctx: ExecutionContext) {
    const url = new URL(request.url);
    const requestId = resolveRequestId(request.headers.get(REQUEST_ID_HEADER));
    const cfRay = sanitizeCfRay(request.headers.get("cf-ray"));
    const method = request.method.toUpperCase();
    const route = url.pathname;
    const startedAtMs = Date.now();
    const shouldLogCompletion = isObservedRequestPath(route);

    return runWithRequestTelemetry(
      { requestId, cfRay, method, route, startedAtMs },
      () =>
        runWithCatalogRequestScope(() =>
          runWithExecutionContext(ctx, () =>
            runWithRequestSignal(request.signal, () =>
              runWithSubrequestBudget(async () => {
                try {
                  const rawResponse = await (async () => {
    const cookie = request.headers.get("cookie") || "";
    const refresh = readAuthCookie(cookie, "oucop_refresh");
    const auth = () => {
      const baseUrl = normalizeSupabaseBaseUrl(env.SUPABASE_URL);
      const key = env.SUPABASE_PUBLISHABLE_KEY;
      return new AuthClient({
        url: `${baseUrl}/auth/v1`,
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
        },
        fetch: supabaseFetch.auth,
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
        hasCustomAuthorizationHeader: true,
      });
    };
    if (url.pathname === "/signin" || url.pathname === "/signout") {
      const headers = new Headers({
        Location: safeRelativeReturnPath(
          url.searchParams.get("return_to") || "/",
        ),
        "Cache-Control": "no-store",
      });
      if (url.pathname === "/signout") {
        if (request.method.toUpperCase() !== "POST") {
          return new Response(null, {
            status: 405,
            headers: {
              Allow: "POST",
              "Cache-Control": "no-store",
            },
          });
        }
        if (request.headers.get("origin") !== url.origin) {
          return new Response(null, {
            status: 403,
            headers: { "Cache-Control": "no-store" },
          });
        }
        const access = readAuthCookie(cookie, "oucop_access");
        if (access || refresh) {
          try {
            const client = auth();
            let revoked = false;
            if (access) {
              try {
                const { error } = await client.admin.signOut(access, "local");
                revoked = !error;
              } catch (error) {
                logError("worker_signout_exception", {
                  route,
                  method,
                  status: 303,
                  stage: "access_signout",
                  errorName: getErrorName(error),
                });
                // Access-token sign-out threw; fall back to refreshSession below.
              }
            }
            if (!revoked && refresh) {
              try {
                const { data } = await client.refreshSession({
                  refresh_token: refresh,
                });
                if (data.session?.access_token) {
                  try {
                    await client.admin.signOut(
                      data.session.access_token,
                      "local",
                    );
                  } catch (error) {
                    logError("worker_signout_exception", {
                      route,
                      method,
                      status: 303,
                      stage: "refreshed_access_signout",
                      errorName: getErrorName(error),
                    });
                    // Best-effort revocation of refreshed token.
                  }
                }
              } catch (error) {
                logError("worker_signout_exception", {
                  route,
                  method,
                  status: 303,
                  stage: "refresh_fallback",
                  errorName: getErrorName(error),
                });
                // Best-effort revocation; always clear local cookies below.
              }
            }
          } catch (error) {
            logError("worker_signout_exception", {
              route,
              method,
              status: 303,
              stage: "revocation",
              errorName: getErrorName(error),
            });
            // Best-effort revocation; always clear local cookies below.
          }
        }
        sessionCookies(headers);
      } else {
        if (request.method === "GET") return loginForm();
        if (
          request.method !== "POST" ||
          request.headers.get("origin") !== url.origin
        )
          return new Response(null, { status: 403 });
        if (
          parseMediaType(request.headers.get("content-type")) !==
          "application/x-www-form-urlencoded"
        )
          return new Response(null, { status: 415 });
        const body = await readBoundedText(request, MAX_SIGNIN_BODY_BYTES);
        if (!body.ok) return new Response(null, { status: body.status });
        if (!body.text) return new Response(null, { status: 400 });
        const form = new URLSearchParams(body.text);
        const credentials = {
          email: (form.get("email") ?? "").trim(),
          password: form.get("password") ?? "",
        };
        const action = form.get("action") === "create" ? "create" : "login";
        const client = auth();
        let data: { session: Session | null } = { session: null };
        let error: { status?: number; code?: string } | null = null;
        try {
          const authResult =
            action === "create"
              ? await client.signUp({
                  ...credentials,
                  options: { emailRedirectTo: url.origin + "/signin" },
                })
              : await client.signInWithPassword(credentials);
          data = authResult.data;
          error = authResult.error;
        } catch (authError) {
          logError("worker_signin_exception", {
            action,
            route,
            method,
            status: 503,
            errorName: getErrorName(authError),
          });
          return loginForm(
            "Sign-in is temporarily unavailable. Try again in a moment or continue as guest.",
            503,
          );
        }
        if (error) {
          const rateLimited = error.status === 429;
          const outage = !rateLimited && isAuthOutageError(error);
          const responseStatus = rateLimited ? 429 : outage ? 503 : 400;
          const log = outage ? logError : logWarn;
          log("worker_signin_error", {
            action,
            route,
            method,
            status: typeof error.status === "number" ? error.status : null,
            responseStatus,
            code: error.code ?? error.status ?? "unknown",
            rateLimited,
            outage,
          });
          return loginForm(
            rateLimited
              ? "Too many attempts. Try again later."
              : outage
                ? "Sign-in is temporarily unavailable. Try again in a moment or continue as guest."
                : "Check your email and password, then try again.",
            responseStatus,
          );
        }
        if (!data.session)
          return loginForm(
            "Check your email to confirm your account, then sign in.",
          );
        sessionCookies(headers, data.session);
      }
      return new Response(null, { status: 303, headers });
    }
    if (request.headers.has(AUTH_OUTAGE_HEADER)) {
      const sanitized = new Headers(request.headers);
      sanitized.delete(AUTH_OUTAGE_HEADER);
      request = new Request(request, { headers: sanitized });
    }
    let session: Session | null = null;
    if (refresh && !readAuthCookie(cookie, "oucop_access")) {
      try {
        const result = await auth().refreshSession({ refresh_token: refresh });
        if (result.error) {
          const outage = isAuthOutageError(result.error);
          logError("worker_refresh_error", {
            route,
            method,
            status:
              typeof result.error.status === "number"
                ? result.error.status
                : 503,
            code: result.error.code ?? result.error.status ?? "unknown",
            outage,
          });
          if (outage) {
            const headers = new Headers(request.headers);
            headers.set(AUTH_OUTAGE_HEADER, "1");
            request = new Request(request, { headers });
          }
        } else {
          session = result.data.session;
          if (session) {
            const headers = new Headers(request.headers);
            headers.set(
              "cookie",
              cookie + "; oucop_access=" + session.access_token,
            );
            request = new Request(request, { headers });
          }
        }
      } catch (error) {
        logError("worker_refresh_exception", {
          route,
          method,
          status: 503,
          errorName: getErrorName(error),
        });
        const headers = new Headers(request.headers);
        headers.set(AUTH_OUTAGE_HEADER, "1");
        request = new Request(request, { headers });
      }
    }
    const response = await handler.fetch(request, env, ctx);
    if (!session) return response;
    const updated = new Response(response.body, response);
    sessionCookies(updated.headers, session);
    return updated;
                  })();
                  const finalResponse = withSecurityHeaders(
                    rawResponse,
                    requestId,
                  );
                  if (shouldLogCompletion) {
                    logInfo("worker_request_completed", {
                      status: finalResponse.status,
                      durationMs: Math.max(0, Date.now() - startedAtMs),
                    });
                  }
                  return finalResponse;
                } catch (error) {
                  if (shouldLogCompletion) {
                    logError("worker_request_failed", {
                      status: 500,
                      durationMs: Math.max(0, Date.now() - startedAtMs),
                      errorName: getErrorName(error),
                    });
                  }
                  throw error;
                }
              }),
            ),
          ),
        ),
    );
  },
  async scheduled(
    controller: ScheduledController,
    env: Cloudflare.Env,
    ctx: ExecutionContext,
  ) {
    const runId = crypto.randomUUID();
    const task = runWithCronTelemetry(
      { runId, cron: controller.cron, startedAtMs: Date.now() },
      async () => {
        const parityPromise = runScheduledSchemaParityCheck({
          cron: controller.cron,
        });
        try {
          await runStorageGc(
            {
              db: study,
              bucket: env.COURSE_PDFS,
              sweepExpiredAiAdmissions: async ({ now, batchSize, dryRun, callsCutoffDay }) => {
                const { data, error } = await database().rpc("sweep_expired_ai_admissions", {
                  p_now: now,
                  p_batch_size: batchSize,
                  p_dry_run: dryRun,
                  p_calls_cutoff_day: callsCutoffDay,
                });
                if (error) throw new Error(error.message);
                const row = (data ?? {}) as Record<string, unknown>;
                return {
                  finalsAiAdmissions: Number(row.finals_ai_admissions ?? 0),
                  finalsAiActive: Number(row.finals_ai_active ?? 0),
                  finalsAiRateCounters: Number(row.finals_ai_rate_counters ?? 0),
                  finalsAiCalls: Number(row.finals_ai_calls ?? 0),
                  hasMore: Boolean(row.has_more),
                };
              },
              loadCatalogDocumentKeys: async (courseIds) => {
                if (!courseIds.length) return { documents: [], manifests: {} };
                const client = database();
                const [documentsResult, coursesResult] = await Promise.all([
                  client
                    .from("documents")
                    .select("course,id,sha256,pages,r2_key")
                    .in("course", courseIds),
                  client
                    .from("courses")
                    .select("id,manifest,revision")
                    .in("id", courseIds),
                ]);
                if (documentsResult.error) throw new Error(documentsResult.error.message);
                if (coursesResult.error) throw new Error(coursesResult.error.message);
                return {
                  documents: (documentsResult.data ?? []).map((row: Record<string, unknown>) => ({
                    course: typeof row.course === "string" ? row.course : "",
                    id: typeof row.id === "string" ? row.id : "",
                    sha256: typeof row.sha256 === "string" ? row.sha256 : "",
                    pages: typeof row.pages === "number" ? row.pages : Number(row.pages),
                    r2_key: typeof row.r2_key === "string" ? row.r2_key : "",
                  })),
                  manifests: Object.fromEntries(
                    (coursesResult.data ?? []).map((row: Record<string, unknown>) => [
                      typeof row.id === "string" ? row.id : "",
                      typeof row.manifest === "string" ? row.manifest : "",
                    ]),
                  ),
                  revisions: Object.fromEntries(
                    (coursesResult.data ?? []).map((row: Record<string, unknown>) => [
                      typeof row.id === "string" ? row.id : "",
                      typeof row.revision === "string" ? row.revision : "",
                    ]),
                  ),
                };
              },
            },
            {
              cron: controller.cron,
              dryRun: isDryRunEnabled(env.FINALS_STORAGE_GC_DRY_RUN),
              logger: createStorageGcLogger(),
            },
          );
        } finally {
          await parityPromise;
        }
      },
    );
    ctx.waitUntil(task);
    await task;
  },
};
export default worker;
