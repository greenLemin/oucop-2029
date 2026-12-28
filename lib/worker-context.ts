import { AsyncLocalStorage } from "node:async_hooks";

export type WaitUntilFn = (promise: Promise<unknown>) => void;

const WAIT_UNTIL_SYMBOL = Symbol.for("oucop.waitUntilStore");
const SUPABASE_ABORT_SYMBOL = Symbol.for("oucop.supabaseAbortStore");
const REQUEST_TELEMETRY_SYMBOL = Symbol.for("oucop.requestTelemetryStore");
const CRON_TELEMETRY_SYMBOL = Symbol.for("oucop.cronTelemetryStore");

export const REQUEST_ID_HEADER = "X-Request-Id";
const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SAFE_CF_RAY_RE = /^[A-Za-z0-9._-]{1,64}$/;

export type RequestTelemetryContext = {
  requestId: string;
  cfRay?: string;
  method: string;
  route: string;
  startedAtMs: number;
};

export type CronTelemetryContext = {
  runId: string;
  cron: string;
  startedAtMs?: number;
};

export type SupabaseRequestContext = {
  /** Ambient request abort signal (undefined inside detached background scopes). */
  signal?: AbortSignal;
  /** Optional default timeout ceiling for Supabase fetches in this scope. */
  timeoutMs?: number;
};

type WorkerContextGlobal = typeof globalThis & {
  [WAIT_UNTIL_SYMBOL]?: AsyncLocalStorage<WaitUntilFn>;
  [SUPABASE_ABORT_SYMBOL]?: AsyncLocalStorage<SupabaseRequestContext>;
  [REQUEST_TELEMETRY_SYMBOL]?: AsyncLocalStorage<RequestTelemetryContext>;
  [CRON_TELEMETRY_SYMBOL]?: AsyncLocalStorage<CronTelemetryContext>;
};

const waitUntilStore = ((globalThis as WorkerContextGlobal)[WAIT_UNTIL_SYMBOL] ??=
  new AsyncLocalStorage<WaitUntilFn>());
const supabaseAbortStore = ((globalThis as WorkerContextGlobal)[
  SUPABASE_ABORT_SYMBOL
] ??= new AsyncLocalStorage<SupabaseRequestContext>());
const requestTelemetryStore = ((globalThis as WorkerContextGlobal)[
  REQUEST_TELEMETRY_SYMBOL
] ??= new AsyncLocalStorage<RequestTelemetryContext>());
const cronTelemetryStore = ((globalThis as WorkerContextGlobal)[
  CRON_TELEMETRY_SYMBOL
] ??= new AsyncLocalStorage<CronTelemetryContext>());

export function resolveRequestId(raw?: string | null): string {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (SAFE_REQUEST_ID_RE.test(trimmed)) {
      return trimmed;
    }
  }
  return crypto.randomUUID();
}

export function sanitizeCfRay(raw?: string | null): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_CF_RAY_RE.test(trimmed)) return undefined;
  return trimmed;
}

export function runWithRequestTelemetry<T>(
  context: RequestTelemetryContext,
  fn: () => T,
): T {
  return requestTelemetryStore.run(context, fn);
}

export function getRequestTelemetry(): RequestTelemetryContext | undefined {
  return requestTelemetryStore.getStore();
}

export function getRequestId(): string | undefined {
  return requestTelemetryStore.getStore()?.requestId;
}

export function runWithCronTelemetry<T>(
  context: CronTelemetryContext,
  fn: () => T,
): T {
  return cronTelemetryStore.run(context, fn);
}

export function getCronTelemetry(): CronTelemetryContext | undefined {
  return cronTelemetryStore.getStore();
}

export const CLEANUP_TIMEOUT_MS = 2_000;
export const CLEANUP_DEADLINE_MS = 5_000;

export function runWithSupabaseAbortContext<T>(
  context: SupabaseRequestContext,
  fn: () => T,
): T {
  return supabaseAbortStore.run(context, fn);
}

export function runWithRequestSignal<T>(
  signal: AbortSignal | undefined,
  fn: () => T,
): T {
  return supabaseAbortStore.run({ signal }, fn);
}

export function runWithDetachedSupabaseContext<T>(
  fn: () => T,
  options?: { timeoutMs?: number },
): T {
  const timeoutMs = options?.timeoutMs;
  const signal =
    timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
  return supabaseAbortStore.run({ signal, timeoutMs }, fn);
}

export function getSupabaseAbortContext(): SupabaseRequestContext | undefined {
  return supabaseAbortStore.getStore();
}

export function runWithWaitUntil<T>(waitUntilFn: WaitUntilFn, fn: () => T): T {
  return waitUntilStore.run(waitUntilFn, fn);
}

export function runWithExecutionContext<T>(
  ctx: Pick<ExecutionContext, "waitUntil"> | undefined,
  fn: () => T,
): T {
  if (!ctx?.waitUntil) return fn();
  return waitUntilStore.run((promise) => ctx.waitUntil(promise), fn);
}

export function waitUntil<T>(promise: Promise<T>): Promise<T> {
  const register = waitUntilStore.getStore();
  if (register) {
    try {
      register(promise.then(() => undefined, () => undefined));
    } catch {
      // Safe no-op fallback outside a Worker request context.
    }
  }
  return promise;
}

export async function withCleanupTimeout<T>(
  task: Promise<T>,
  timeoutMs = CLEANUP_TIMEOUT_MS,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const safeTask = task.catch(() => undefined);
  try {
    return await Promise.race([
      safeTask,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Register the cleanup promise with the Worker execution context so the
 * runtime waits for it to settle, while bounding how long the response path
 * awaits that cleanup. When passed a factory thunk, executes it inside a
 * detached Supabase abort scope that ignores client disconnect signals while
 * enforcing a strict bounded cleanup deadline.
 */
export async function settleCleanup<T>(
  taskOrFactory: Promise<T> | (() => Promise<T>),
  timeoutMs = CLEANUP_TIMEOUT_MS,
  deadlineMs = CLEANUP_DEADLINE_MS,
): Promise<T | undefined> {
  const task =
    typeof taskOrFactory === "function"
      ? runWithDetachedSupabaseContext(
          () => {
            try {
              return Promise.resolve(taskOrFactory());
            } catch (error) {
              return Promise.reject(error);
            }
          },
          { timeoutMs: deadlineMs },
        )
      : taskOrFactory;
  waitUntil(task);
  return withCleanupTimeout(task, timeoutMs);
}
