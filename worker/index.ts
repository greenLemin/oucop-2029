import { withSentry } from "@sentry/cloudflare";
import handler from "vinext/server/fetch-handler";
import { AuthClient, type Session } from "@supabase/auth-js";
import { database, normalizeSupabaseBaseUrl, study, supabaseFetch } from "../db";
import { safeRelativeReturnPath } from "../lib/account-links";
import {
  buildSignInRedirectPath,
  clearRecoveryCookie,
  clearSignInEmailCookie,
  formatRecoveryCookie,
  formatSignInEmailCookie,
  readRecoveryCookie,
  SIGNIN_EMAIL_COOKIE,
  type SignInErrorCode,
  type SignInMode,
  type SignInStatusCode,
} from "../lib/signin";
import {
  AUTH_OUTAGE_HEADER,
  isAuthOutageError,
  readAuthCookie,
  resolveAuthErrorStatus,
} from "../lib/auth-outage";
import { parseMediaType, readBoundedText } from "../lib/bounded-body";
import {
  isDryRunEnabled,
  runStorageGc,
  SAFE_SUBREQUEST_BUDGET,
  type StorageGcSummary,
} from "../lib/storage-gc";
import {
  CRON_ALERT_SUBREQUEST_RESERVE,
  handleStorageGcResult,
} from "../lib/cron-alert";
import { runScheduledSchemaParityCheck } from "../lib/schema-parity";
import {
  createStorageGcLogger,
  getErrorName,
  logError,
  logInfo,
  logWarn,
} from "../lib/observability/logger";
import {
  attachSentryCronContext,
  attachSentryRequestContext,
  createWorkerSentryOptions,
  withStorageGcCronCheckIn,
} from "../lib/observability/sentry";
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
const MIN_SIGNUP_PASSWORD_LENGTH = 8;
const APP_VERSION_HEADER = "X-App-Version";
const WORKER_VERSION_HEADER = "X-Worker-Version";
const SAFE_VERSION_HEADER_RE = /^[a-zA-Z0-9._-]{1,64}$/;

function sanitizeVersionHeader(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  return SAFE_VERSION_HEADER_RE.test(trimmed) ? trimmed : fallback;
}

const APP_VERSION = sanitizeVersionHeader(
  typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : undefined,
  "dev",
);

function getTrustedClientIp(request: Request): string | null {
  const raw = request.headers.get("cf-connecting-ip")?.trim() ?? "";
  if (!raw || raw.length > 128 || /[\r\n,]/.test(raw)) return null;
  return raw;
}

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

function withSecurityHeaders(
  response: Response,
  requestId?: string,
  workerVersion?: string,
): Response {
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
  headers.set(APP_VERSION_HEADER, APP_VERSION);
  headers.set(
    WORKER_VERSION_HEADER,
    sanitizeVersionHeader(workerVersion, "local"),
  );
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

function signInRedirect(options: {
  returnTo: string;
  mode?: SignInMode;
  error?: SignInErrorCode | null;
  status?: SignInStatusCode | null;
  email?: string;
  clearEmail?: boolean;
  recoveryToken?: string;
  clearRecovery?: boolean;
}) {
  const headers = new Headers({
    Location: buildSignInRedirectPath({
      returnTo: options.returnTo,
      mode: options.mode,
      error: options.error,
      status: options.status,
    }),
    "Cache-Control": "no-store",
  });
  if (options.clearEmail) {
    headers.append("Set-Cookie", clearSignInEmailCookie());
  } else if (options.email) {
    const emailCookie = formatSignInEmailCookie(options.email);
    if (emailCookie) headers.append("Set-Cookie", emailCookie);
  }
  if (options.clearRecovery) {
    headers.append("Set-Cookie", clearRecoveryCookie());
  } else if (options.recoveryToken) {
    const recoveryCookie = formatRecoveryCookie(options.recoveryToken);
    if (recoveryCookie) headers.append("Set-Cookie", recoveryCookie);
  }
  return new Response(null, { status: 303, headers });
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
      () => {
        attachSentryRequestContext(env);
        return runWithCatalogRequestScope(() =>
          runWithExecutionContext(ctx, () =>
            runWithRequestSignal(request.signal, () =>
              runWithSubrequestBudget(async () => {
                try {
                  const rawResponse = await (async () => {
    const cookie = request.headers.get("cookie") || "";
    const refresh = readAuthCookie(cookie, "oucop_refresh");
    const clientIp = getTrustedClientIp(request);
    const auth = () => {
      const baseUrl = normalizeSupabaseBaseUrl(env.SUPABASE_URL);
      const key = env.SUPABASE_PUBLISHABLE_KEY;
      const authHeaders: Record<string, string> = {
        apikey: key,
        Authorization: `Bearer ${key}`,
      };
      if (clientIp) {
        authHeaders["X-Forwarded-For"] = clientIp;
      }
      return new AuthClient({
        url: `${baseUrl}/auth/v1`,
        headers: authHeaders,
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
        headers.append("Set-Cookie", clearRecoveryCookie());
      } else {
        const method = request.method.toUpperCase();
        if (method === "GET" || method === "HEAD") {
          const response = await handler.fetch(request, env, ctx);
          const pageHeaders = new Headers(response.headers);
          pageHeaders.set("Cache-Control", "no-store");
          if (readAuthCookie(cookie, SIGNIN_EMAIL_COOKIE)) {
            pageHeaders.append("Set-Cookie", clearSignInEmailCookie());
          }
          return new Response(response.body, {
            status: response.status,
            statusText: response.statusText,
            headers: pageHeaders,
          });
        }
        if (method !== "POST" || request.headers.get("origin") !== url.origin) {
          return new Response(null, {
            status: 403,
            headers: { "Cache-Control": "no-store" },
          });
        }
        if (
          parseMediaType(request.headers.get("content-type")) !==
          "application/x-www-form-urlencoded"
        ) {
          return new Response(null, {
            status: 415,
            headers: { "Cache-Control": "no-store" },
          });
        }
        const body = await readBoundedText(request, MAX_SIGNIN_BODY_BYTES);
        if (!body.ok) {
          return new Response(null, {
            status: body.status,
            headers: { "Cache-Control": "no-store" },
          });
        }
        if (!body.text) {
          return new Response(null, {
            status: 400,
            headers: { "Cache-Control": "no-store" },
          });
        }
        const form = new URLSearchParams(body.text);
        const returnTo = safeRelativeReturnPath(
          url.searchParams.get("return_to") || form.get("return_to") || "/",
        );
        headers.set("Location", returnTo);
        const action = form.get("action") ?? "login";
        if (action === "stash_recovery") {
          const recoveryToken = (
            form.get("recovery_access_token") ?? ""
          ).trim();
          const recoveryCookie = formatRecoveryCookie(recoveryToken);
          if (!recoveryCookie) {
            return new Response(null, {
              status: 400,
              headers: { "Cache-Control": "no-store" },
            });
          }
          const stashHeaders = new Headers({
            "Cache-Control": "no-store",
          });
          stashHeaders.append("Set-Cookie", recoveryCookie);
          return new Response(null, { status: 204, headers: stashHeaders });
        }
        const email = (form.get("email") ?? "").trim();
        const password = form.get("password") ?? "";
        const client = auth();

        if (action === "reset") {
          if (!email) {
            return signInRedirect({
              returnTo,
              mode: "reset",
              error: "missing_email",
            });
          }
          try {
            const { error } = await client.resetPasswordForEmail(email, {
              redirectTo: `${url.origin}${buildSignInRedirectPath({
                returnTo,
                mode: "recovery",
              })}`,
            });
            if (error) {
              if (error.status === 429) {
                return signInRedirect({
                  returnTo,
                  mode: "reset",
                  error: "rate_limited",
                  email,
                });
              }
              if (isAuthOutageError(error)) {
                return signInRedirect({
                  returnTo,
                  mode: "reset",
                  error: "unavailable",
                  email,
                });
              }
            }
          } catch (authError) {
            logError("worker_password_reset_exception", {
              route,
              method,
              status: 303,
              errorName: getErrorName(authError),
            });
            return signInRedirect({
              returnTo,
              mode: "reset",
              error: "unavailable",
              email,
            });
          }
          return signInRedirect({
            returnTo,
            mode: "reset",
            status: "reset_sent",
            email,
          });
        }

        if (action === "update_password") {
          const submittedRecoveryToken = (
            form.get("recovery_access_token") ?? ""
          ).trim();
          const confirmPassword = form.get("confirm_password");
          if (password.length < 8) {
            return signInRedirect({
              returnTo,
              mode: "recovery",
              error: "password_too_short",
              ...(submittedRecoveryToken
                ? { recoveryToken: submittedRecoveryToken }
                : {}),
            });
          }
          if (confirmPassword !== null && password !== confirmPassword) {
            return signInRedirect({
              returnTo,
              mode: "recovery",
              error: "password_mismatch",
              ...(submittedRecoveryToken
                ? { recoveryToken: submittedRecoveryToken }
                : {}),
            });
          }
          let recoveryAccessToken = submittedRecoveryToken;
          let tokenFromRecovery = Boolean(submittedRecoveryToken);
          const tokenHash = (form.get("token_hash") ?? "").trim();
          if (tokenHash) {
            try {
              const verified = await client.verifyOtp({
                token_hash: tokenHash,
                type: "recovery",
              });
              if (verified.error || !verified.data.session?.access_token) {
                const outage = Boolean(
                  verified.error && isAuthOutageError(verified.error),
                );
                return signInRedirect({
                  returnTo,
                  mode: "reset",
                  error: outage ? "unavailable" : "invalid_recovery",
                  clearRecovery: !outage,
                });
              }
              recoveryAccessToken = verified.data.session.access_token;
              tokenFromRecovery = true;
            } catch (authError) {
              logError("worker_recovery_verify_exception", {
                route,
                method,
                status: 303,
                errorName: getErrorName(authError),
              });
              return signInRedirect({
                returnTo,
                mode: "reset",
                error: "unavailable",
              });
            }
          } else if (!recoveryAccessToken) {
            const cookieRecoveryToken = readRecoveryCookie(cookie);
            if (cookieRecoveryToken) {
              recoveryAccessToken = cookieRecoveryToken;
              tokenFromRecovery = true;
            } else {
              recoveryAccessToken = readAuthCookie(cookie, "oucop_access") ?? "";
            }
          }
          if (!recoveryAccessToken) {
            return signInRedirect({
              returnTo,
              mode: "reset",
              error: "invalid_recovery",
              clearRecovery: true,
            });
          }
          try {
            const baseUrl = normalizeSupabaseBaseUrl(env.SUPABASE_URL);
            const updateHeaders: Record<string, string> = {
              apikey: env.SUPABASE_PUBLISHABLE_KEY,
              Authorization: `Bearer ${recoveryAccessToken}`,
              "Content-Type": "application/json",
            };
            if (clientIp) {
              updateHeaders["X-Forwarded-For"] = clientIp;
            }
            const updateResponse = await supabaseFetch.auth(
              `${baseUrl}/auth/v1/user`,
              {
                method: "PUT",
                headers: updateHeaders,
                body: JSON.stringify({ password }),
              },
            );
            if (!updateResponse.ok) {
              const errorCode: SignInErrorCode =
                updateResponse.status === 429
                  ? "rate_limited"
                  : updateResponse.status === 408 ||
                      updateResponse.status >= 500
                    ? "unavailable"
                    : updateResponse.status === 401 ||
                        updateResponse.status === 403
                      ? "invalid_recovery"
                      : "update_failed";
              return signInRedirect({
                returnTo,
                mode:
                  errorCode === "invalid_recovery" ? "reset" : "recovery",
                error: errorCode,
                ...(errorCode === "invalid_recovery"
                  ? { clearRecovery: true }
                  : tokenFromRecovery
                    ? { recoveryToken: recoveryAccessToken }
                    : {}),
              });
            }
          } catch (authError) {
            logError("worker_password_update_exception", {
              route,
              method,
              status: 303,
              errorName: getErrorName(authError),
            });
            return signInRedirect({
              returnTo,
              mode: "recovery",
              error: "unavailable",
              ...(tokenFromRecovery
                ? { recoveryToken: recoveryAccessToken }
                : {}),
            });
          }
          return signInRedirect({
            returnTo,
            mode: "signin",
            status: "password_updated",
            clearEmail: true,
            clearRecovery: true,
          });
        }

        const mode: SignInMode = action === "create" ? "create" : "signin";
        if (action === "create" && password.length < MIN_SIGNUP_PASSWORD_LENGTH) {
          return signInRedirect({
            returnTo,
            mode: "create",
            error: "password_too_short",
            email,
          });
        }
        const credentials = { email, password };
        let data: { session: Session | null } = { session: null };
        let error: { status?: number; code?: string } | null = null;
        try {
          const authResult =
            action === "create"
              ? await client.signUp({
                  ...credentials,
                  options: { emailRedirectTo: `${url.origin}/signin` },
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
          return signInRedirect({
            returnTo,
            mode,
            error: "unavailable",
            email,
          });
        }
        if (error) {
          const rateLimited = error.status === 429;
          const outage = !rateLimited && isAuthOutageError(error);
          const errorCode: SignInErrorCode = rateLimited
            ? "rate_limited"
            : outage
              ? "unavailable"
              : "invalid_credentials";
          const log = outage ? logError : logWarn;
          log("worker_signin_error", {
            action,
            route,
            method,
            status: resolveAuthErrorStatus(error),
            responseStatus: 303,
            code: error.code ?? error.status ?? "unknown",
            rateLimited,
            outage,
          });
          return signInRedirect({
            returnTo,
            mode,
            error: errorCode,
            email,
          });
        }
        if (!data.session) {
          return signInRedirect({
            returnTo,
            mode,
            status: "confirm_email",
            email,
          });
        }
        headers.append("Set-Cookie", clearSignInEmailCookie());
        headers.append("Set-Cookie", clearRecoveryCookie());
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
            status: resolveAuthErrorStatus(result.error) ?? 503,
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
                    env.CF_VERSION_METADATA?.id,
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
        );
      },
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
        const gcLogger = createStorageGcLogger();
        attachSentryCronContext(env);
        const summary: StorageGcSummary = await withStorageGcCronCheckIn(
          {
            cron: controller.cron,
            env,
            isOk: (gcSummary) => gcSummary.errors === 0,
          },
          async () => {
            const parityPromise = runScheduledSchemaParityCheck({
              cron: controller.cron,
              failOnDrift: true,
            }).then(
              (report) => ({ status: "fulfilled" as const, report }),
              (error: unknown) => ({ status: "rejected" as const, error }),
            );
            let gcFailed = false;
            try {
              return await runStorageGc(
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
                  loadCatalogDocumentKeys: async (courseIds, options) => {
                    const revisionCourseIds = options?.revisionCourseIds ?? [];
                    const allCourseIds = [...new Set([...courseIds, ...revisionCourseIds])];
                    if (!courseIds.length && !allCourseIds.length) {
                      return { documents: [], manifests: {}, revisions: {} };
                    }
                    const client = database();
                    const [documentsResult, coursesResult] = await Promise.all([
                      courseIds.length
                        ? client
                            .from("documents")
                            .select("course,id,sha256,pages,r2_key")
                            .in("course", courseIds)
                        : Promise.resolve({ data: [], error: null }),
                      client
                        .from("courses")
                        .select("id,manifest,revision")
                        .in("id", allCourseIds),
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
                  loadCourseRevisions: async (courseIds) => {
                    if (!courseIds.length) return { manifests: {}, revisions: {} };
                    const { data, error } = await database()
                      .from("courses")
                      .select("id,manifest,revision")
                      .in("id", courseIds);
                    if (error) throw new Error(error.message);
                    return {
                      manifests: Object.fromEntries(
                        (data ?? []).map((row: Record<string, unknown>) => [
                          typeof row.id === "string" ? row.id : "",
                          typeof row.manifest === "string" ? row.manifest : "",
                        ]),
                      ),
                      revisions: Object.fromEntries(
                        (data ?? []).map((row: Record<string, unknown>) => [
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
                  limits: {
                    maxSubrequestsPerRun:
                      SAFE_SUBREQUEST_BUDGET - CRON_ALERT_SUBREQUEST_RESERVE,
                  },
                  logger: gcLogger,
                },
              );
            } catch (error) {
              gcFailed = true;
              throw error;
            } finally {
              const parityResult = await parityPromise;
              if (!gcFailed && parityResult.status === "rejected") {
                throw parityResult.error;
              }
            }
          },
        );
        await handleStorageGcResult({
          summary,
          webhookUrl: env.ALERT_WEBHOOK_URL,
          logger: gcLogger,
        });
      },
    );
    ctx.waitUntil(task.catch(() => undefined));
    await task;
  },
};
export default withSentry(createWorkerSentryOptions, worker);
