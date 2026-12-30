import { getErrorName } from "./observability/logger";
import type {
  StorageGcLogger,
  StorageGcMode,
  StorageGcStepId,
  StorageGcSummary,
} from "./storage-gc";

export const CRON_ALERT_TIMEOUT_MS = 3_000;
export const CRON_ALERT_SUBREQUEST_RESERVE = 1;

export interface CronAlertPayload {
  event: "storage_gc_failed";
  cron: string;
  mode: StorageGcMode;
  errors: number;
  failedSteps: StorageGcStepId[];
  durationMs: number;
  timestamp: string;
}

export class StorageGcFailureError extends Error {
  readonly cron: string;
  readonly mode: StorageGcMode;
  readonly errors: number;
  readonly failedSteps: StorageGcStepId[];
  readonly durationMs: number;

  constructor(
    summary: Pick<
      StorageGcSummary,
      "cron" | "mode" | "errors" | "failedSteps" | "durationMs"
    >,
  ) {
    const steps =
      summary.failedSteps.length > 0 ? summary.failedSteps.join(",") : "unknown";
    super(
      `Storage GC failed (cron=${summary.cron || "manual"}, mode=${summary.mode}, errors=${summary.errors}, failedSteps=${steps})`,
    );
    this.name = "StorageGcFailureError";
    this.cron = summary.cron;
    this.mode = summary.mode;
    this.errors = summary.errors;
    this.failedSteps = [...summary.failedSteps];
    this.durationMs = summary.durationMs;
  }
}

export function parseAlertWebhookUrl(raw?: string | null): URL | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function buildCronAlertPayload(
  summary: Pick<
    StorageGcSummary,
    "cron" | "mode" | "errors" | "failedSteps" | "durationMs"
  >,
  now = new Date(),
): CronAlertPayload {
  return {
    event: "storage_gc_failed",
    cron: summary.cron,
    mode: summary.mode,
    errors: summary.errors,
    failedSteps: [...summary.failedSteps],
    durationMs: summary.durationMs,
    timestamp: now.toISOString(),
  };
}

export async function sendCronFailureAlert(options: {
  webhookUrl?: string | null;
  summary: Pick<
    StorageGcSummary,
    "cron" | "mode" | "errors" | "failedSteps" | "durationMs"
  >;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  logger?: Pick<StorageGcLogger, "warn" | "error">;
  now?: Date;
}): Promise<boolean> {
  const rawUrl = options.webhookUrl?.trim();
  if (!rawUrl) {
    return false;
  }

  const parsedUrl = parseAlertWebhookUrl(rawUrl);
  if (!parsedUrl) {
    options.logger?.warn("cron_alert_webhook_invalid", {
      cron: options.summary.cron,
      mode: options.summary.mode,
      reason: "https_required",
    });
    return false;
  }

  const timeoutMs =
    typeof options.timeoutMs === "number" &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? options.timeoutMs
      : CRON_ALERT_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const payload = buildCronAlertPayload(options.summary, options.now);

  const controller = new AbortController();
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([controller.signal, timeoutSignal]);
  const timer = setTimeout(() => {
    controller.abort(new DOMException("Webhook alert timed out", "TimeoutError"));
  }, timeoutMs);

  try {
    const response = await fetchImpl(parsedUrl.toString(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      signal,
    });

    if (!response.ok) {
      options.logger?.error("cron_alert_webhook_failed", {
        cron: options.summary.cron,
        mode: options.summary.mode,
        status: response.status,
      });
      return false;
    }

    return true;
  } catch (error) {
    options.logger?.error("cron_alert_webhook_error", {
      cron: options.summary.cron,
      mode: options.summary.mode,
      errorName: getErrorName(error),
    });
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function handleStorageGcResult(options: {
  summary: StorageGcSummary;
  webhookUrl?: string | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  logger?: Pick<StorageGcLogger, "warn" | "error">;
  now?: Date;
}): Promise<void> {
  if (options.summary.errors <= 0) {
    return;
  }

  await sendCronFailureAlert({
    webhookUrl: options.webhookUrl,
    summary: options.summary,
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
    logger: options.logger,
    now: options.now,
  });

  throw new StorageGcFailureError(options.summary);
}
