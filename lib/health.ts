export const READY_CHECK_TIMEOUT_MS = 3_000;
export const DEFAULT_APP_VERSION = "0.1.0";

const SAFE_VERSION_RE = /^[A-Za-z0-9._+-]{1,64}$/;

export interface HealthPayload {
  ok: true;
  status: "ok";
  timestamp: string;
  version: string;
}

export interface ReadinessCheckResult {
  ok: boolean;
  status: "ok" | "timeout" | "error";
}

export interface ReadinessPayload {
  ok: boolean;
  status: "ready" | "degraded";
  timestamp: string;
  checks: {
    supabase: ReadinessCheckResult;
    r2: ReadinessCheckResult;
  };
}

export function resolveAppVersion(raw?: string | null): string {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (SAFE_VERSION_RE.test(trimmed)) {
      return trimmed;
    }
  }
  return DEFAULT_APP_VERSION;
}

export function buildHealthPayload(options?: {
  version?: string | null;
  now?: Date;
}): HealthPayload {
  return {
    ok: true,
    status: "ok",
    timestamp: (options?.now ?? new Date()).toISOString(),
    version: resolveAppVersion(options?.version),
  };
}

export function createHealthResponse(
  method: "GET" | "HEAD",
  options?: { version?: string | null; now?: Date },
): Response {
  const headers = {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
  };
  if (method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }
  const payload = buildHealthPayload(options);
  return new Response(JSON.stringify(payload), { status: 200, headers });
}

function isTimeoutError(error: unknown, timeoutSignal: AbortSignal): boolean {
  if (timeoutSignal.aborted) return true;
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  return name === "TimeoutError" || name === "AbortError";
}

async function runBoundedCheck(
  check: (signal: AbortSignal) => Promise<void>,
  timeoutMs: number,
): Promise<ReadinessCheckResult> {
  const controller = new AbortController();
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([controller.signal, timeoutSignal]);
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onTimeout: (() => void) | undefined;

  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      const triggerTimeout = () => {
        timedOut = true;
        controller.abort(new DOMException("Readiness check timed out", "TimeoutError"));
        reject(new DOMException("Readiness check timed out", "TimeoutError"));
      };
      onTimeout = triggerTimeout;
      if (timeoutSignal.aborted) {
        triggerTimeout();
        return;
      }
      timeoutSignal.addEventListener("abort", triggerTimeout, { once: true });
      timer = setTimeout(triggerTimeout, timeoutMs);
    });

    const taskPromise = Promise.resolve().then(() => check(signal));
    // Prevent unhandled rejections if the check settles after timeout.
    taskPromise.catch(() => undefined);

    await Promise.race([taskPromise, timeoutPromise]);
    return { ok: true, status: "ok" };
  } catch (error) {
    return {
      ok: false,
      status: timedOut || isTimeoutError(error, timeoutSignal) ? "timeout" : "error",
    };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    controller.abort();
    if (onTimeout) {
      timeoutSignal.removeEventListener("abort", onTimeout);
    }
  }
}

export async function runReadinessChecks(options: {
  checkSupabase: (signal: AbortSignal) => Promise<void>;
  checkR2: (signal: AbortSignal) => Promise<void>;
  timeoutMs?: number;
  now?: Date;
}): Promise<ReadinessPayload> {
  const timeoutMs =
    typeof options.timeoutMs === "number" &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? options.timeoutMs
      : READY_CHECK_TIMEOUT_MS;

  const [supabase, r2] = await Promise.all([
    runBoundedCheck(options.checkSupabase, timeoutMs),
    runBoundedCheck(options.checkR2, timeoutMs),
  ]);

  const ok = supabase.ok && r2.ok;
  return {
    ok,
    status: ok ? "ready" : "degraded",
    timestamp: (options.now ?? new Date()).toISOString(),
    checks: { supabase, r2 },
  };
}

export function createReadinessResponse(
  method: "GET" | "HEAD",
  payload: ReadinessPayload,
): Response {
  const status = payload.ok ? 200 : 503;
  const headers = {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
  };
  if (method === "HEAD") {
    return new Response(null, { status, headers });
  }
  return new Response(JSON.stringify(payload), { status, headers });
}
