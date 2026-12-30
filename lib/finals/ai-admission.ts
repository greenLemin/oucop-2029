import { database } from "@/db";
import { logError, logWarn } from "../observability/logger";
import { config, FinalsError } from "./db";

export type AdmissionInput = { user: string; pool: string; clientIp?: string };

export type RateScopeEntry = {
  scope_key: string;
  limit: number;
  window_start?: number;
  expires_at?: number;
};

export type RateScopeAdmissionOutcome = {
  admitted?: boolean;
  scope?: string;
};

const windowMs = 60_000;
const activeMs = 135_000;
const DEFAULT_CONCURRENCY_RETRY_AFTER_SECONDS = 3;
const MAX_CONCURRENCY_RETRY_AFTER_SECONDS = 5;
const encoder = new TextEncoder();
const dayFormat = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", dateStyle: "short" });

export function positiveLimit(raw: string | undefined, fallback: number) {
  const parsed = Math.floor(Number(raw));
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : fallback;
}

export function concurrencyRetryAfterSeconds() {
  return Math.min(
    MAX_CONCURRENCY_RETRY_AFTER_SECONDS,
    positiveLimit(
      config.FINALS_AI_CONCURRENCY_RETRY_AFTER_SECONDS,
      DEFAULT_CONCURRENCY_RETRY_AFTER_SECONDS,
    ),
  );
}

export function admissionDenialRetryAfter(
  kind: string | undefined,
  now: number,
  windowStart: number,
) {
  if (kind === "concurrency" || kind === "concurrent") {
    return concurrencyRetryAfterSeconds();
  }
  return Math.max(1, Math.ceil((windowStart + windowMs - now) / 1000));
}

function limitFor(pool: string) {
  const anonymous = pool === "anonymous";
  return {
    callsPerMinute: positiveLimit(config[anonymous ? "FINALS_AI_ANON_PER_MINUTE" : "FINALS_AI_USER_PER_MINUTE"], anonymous ? 120 : 180),
    concurrent: positiveLimit(config[anonymous ? "FINALS_AI_ANON_CONCURRENT" : "FINALS_AI_USER_CONCURRENT"], anonymous ? 1 : 2),
  };
}

export async function rateLimitDigest(namespace: string, value: string, allowGuestSigningKey = false) {
  const secret = config.FINALS_RATE_LIMIT_KEY?.trim() ||
    (allowGuestSigningKey ? config.FINALS_GUEST_SIGNING_KEY?.trim() : undefined);
  if (!secret) throw new FinalsError("Rate limiting unavailable.", 503);
  const body = namespace + "\0" + value;
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(body)));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function scopesFor(input: AdmissionInput) {
  const userLimit = limitFor(input.pool);
  const clientIp = input.clientIp?.trim();
  return {
    userKey: await rateLimitDigest("user", input.user),
    ipKey: clientIp ? await rateLimitDigest("ip", clientIp) : undefined,
    userLimit,
  };
}

function summarizeScopeKey(key: string) {
  const parts = key.split(":");
  if (parts.length >= 2 && /^[0-9a-f]{32,}$/i.test(parts[parts.length - 1])) {
    return parts.slice(0, -1).join(":");
  }
  return key;
}

export async function admitProviderCall(input: AdmissionInput) {
  const now = Date.now();
  const callId = crypto.randomUUID();
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const expiresAt = windowStart + windowMs * 2;
  const activeExpiresAt = now + activeMs;
  const anonymous = input.pool === "anonymous";
  const { userKey, ipKey, userLimit } = await scopesFor(input);
  const anonIpBasePerMinute = positiveLimit(config.FINALS_AI_ANON_IP_PER_MINUTE, 30);
  const anonIpBaseConcurrent = positiveLimit(config.FINALS_AI_ANON_IP_CONCURRENT, 2);
  const anonIpScope = anonymous ? (ipKey ? "anon-ip:" + ipKey : "anon-ip:missing") : null;
  const anonIpPerMinute = anonymous ? (ipKey ? anonIpBasePerMinute : Math.min(10, anonIpBasePerMinute)) : null;
  const anonIpConcurrent = anonymous ? (ipKey ? anonIpBaseConcurrent : Math.min(1, anonIpBaseConcurrent)) : null;
  const anonGlobalPerMinute = anonymous ? positiveLimit(config.FINALS_AI_ANON_GLOBAL_PER_MINUTE, 240) : null;
  const anonGlobalConcurrent = anonymous ? positiveLimit(config.FINALS_AI_ANON_GLOBAL_CONCURRENT, 16) : null;
  const ipPerMinute = ipKey ? positiveLimit(config.FINALS_AI_IP_PER_MINUTE, 600) : null;
  const ipConcurrent = ipKey ? positiveLimit(config.FINALS_AI_IP_CONCURRENT, 48) : null;
  const globalPerMinute = positiveLimit(config.FINALS_AI_GLOBAL_PER_MINUTE, 1_200);
  const globalConcurrent = positiveLimit(config.FINALS_AI_GLOBAL_CONCURRENT, 96);
  const day = dayFormat.format(new Date(now));

  const { data, error } = await database().rpc("admit_ai_call", {
    p_call_id: callId,
    p_user_scope: "user:" + userKey,
    p_user_per_minute: userLimit.callsPerMinute,
    p_user_concurrent: userLimit.concurrent,
    p_ip_scope: ipKey ? "ip:" + ipKey : null,
    p_ip_per_minute: ipPerMinute,
    p_ip_concurrent: ipConcurrent,
    p_global_per_minute: globalPerMinute,
    p_global_concurrent: globalConcurrent,
    p_now: now,
    p_window_start: windowStart,
    p_admission_expires_at: expiresAt,
    p_active_expires_at: activeExpiresAt,
    p_anon_ip_scope: anonIpScope,
    p_anon_ip_per_minute: anonIpPerMinute,
    p_anon_ip_concurrent: anonIpConcurrent,
    p_anon_global_per_minute: anonGlobalPerMinute,
    p_anon_global_concurrent: anonGlobalConcurrent,
    p_user_id: input.user,
    p_day: day,
    p_pool: input.pool,
  });
  if (error) {
    logError("admit_ai_call", {
      callId,
      pool: input.pool,
      code: error.code,
    });
    throw Error(error.message);
  }
  const outcome = data as { admitted?: boolean; scope?: string; kind?: string } | null;
  if (!outcome?.admitted) {
    const retryAfter = admissionDenialRetryAfter(outcome?.kind, now, windowStart);
    logWarn("finals_ai_admission_denied", {
      callId,
      pool: input.pool,
      scope: outcome?.scope ?? "unknown",
      kind: outcome?.kind ?? "unknown",
      retryAfter,
    });
    throw new FinalsError("AI capacity is busy. Try again in a moment.", 429, { "Retry-After": String(retryAfter) });
  }
  return callId;
}

export async function releaseProviderCall(callId: string) {
  let last: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const { error } = await database().rpc("release_ai_call", {
        p_call_id: callId,
      });
      if (error) {
        logError("release_ai_call", {
          callId,
          attempt: attempt + 1,
          code: error.code,
        });
        throw Error(error.message);
      }
      return;
    } catch (error) {
      last = error;
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
  throw last;
}

export async function admitRateScopes(input: {
  callId?: string;
  scopes: RateScopeEntry[];
  now: number;
  windowStart: number;
  expiresAt: number;
}): Promise<RateScopeAdmissionOutcome | null> {
  const callId = input.callId ?? crypto.randomUUID();
  const { data, error } = await database().rpc("admit_rate_scopes", {
    p_call_id: callId,
    p_scopes: input.scopes,
    p_now: input.now,
    p_window_start: input.windowStart,
    p_expires_at: input.expiresAt,
  });
  if (error) {
    logError("admit_rate_scopes", {
      callId,
      scopes: input.scopes.map((entry) => summarizeScopeKey(entry.scope_key)),
      code: error.code,
    });
    throw Error(error.message);
  }
  return data as RateScopeAdmissionOutcome | null;
}

async function admitChatWrite(options: {
  user: string;
  clientIp?: string;
  pool: "anonymous" | "tutor";
  namespacePrefix: "chat-write" | "tutor-write";
  missingIpScopeKey: string;
  userPerMinute: number;
  ipPerMinute: number;
  missingIpCap: number;
  globalPerMinute: number;
  deniedEvent: string;
  deniedMessage: string;
}) {
  const now = Date.now();
  const callId = crypto.randomUUID();
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const expiresAt = windowStart + windowMs * 2;
  const userKey = await rateLimitDigest(
    `${options.namespacePrefix}-user`,
    options.user,
  );
  const clientIp = options.clientIp?.trim();
  const ipKey = clientIp
    ? await rateLimitDigest(`${options.namespacePrefix}-ip`, clientIp)
    : undefined;
  const scopes: RateScopeEntry[] = [
    {
      scope_key: `${options.namespacePrefix}:user:${userKey}`,
      limit: options.userPerMinute,
    },
    ipKey
      ? {
          scope_key: `${options.namespacePrefix}:ip:${ipKey}`,
          limit: options.ipPerMinute,
        }
      : {
          scope_key: options.missingIpScopeKey,
          limit: Math.min(options.missingIpCap, options.ipPerMinute),
        },
    {
      scope_key: `${options.namespacePrefix}:global`,
      limit: options.globalPerMinute,
    },
  ];
  const outcome = await admitRateScopes({
    callId,
    scopes,
    now,
    windowStart,
    expiresAt,
  });
  if (!outcome?.admitted) {
    const retryAfter = Math.max(1, Math.ceil((windowStart + windowMs - now) / 1000));
    logWarn(options.deniedEvent, {
      callId,
      pool: options.pool,
      scope: outcome?.scope?.split(":")[1] ?? "unknown",
      retryAfter,
    });
    throw new FinalsError(options.deniedMessage, 429, {
      "Retry-After": String(retryAfter),
    });
  }
}

export async function admitGuestChatWrite(input: { user: string; clientIp?: string }) {
  await admitChatWrite({
    user: input.user,
    clientIp: input.clientIp,
    pool: "anonymous",
    namespacePrefix: "chat-write",
    missingIpScopeKey: "chat-write:ip:missing",
    userPerMinute: positiveLimit(config.FINALS_GUEST_CHAT_WRITES_USER_PER_MINUTE, 20),
    ipPerMinute: positiveLimit(config.FINALS_GUEST_CHAT_WRITES_IP_PER_MINUTE, 30),
    missingIpCap: 10,
    globalPerMinute: positiveLimit(config.FINALS_GUEST_CHAT_WRITES_GLOBAL_PER_MINUTE, 120),
    deniedEvent: "finals_guest_chat_write_denied",
    deniedMessage: "Too many guest tutor write requests. Try again in a moment.",
  });
}

export async function admitTutorAccountWrite(input: { user: string; clientIp?: string }) {
  await admitChatWrite({
    user: input.user,
    clientIp: input.clientIp,
    pool: "tutor",
    namespacePrefix: "tutor-write",
    missingIpScopeKey: "tutor-write:ip:missing",
    userPerMinute: positiveLimit(config.FINALS_TUTOR_CHAT_WRITES_USER_PER_MINUTE, 60),
    ipPerMinute: positiveLimit(config.FINALS_TUTOR_CHAT_WRITES_IP_PER_MINUTE, 120),
    missingIpCap: 30,
    globalPerMinute: positiveLimit(config.FINALS_TUTOR_CHAT_WRITES_GLOBAL_PER_MINUTE, 600),
    deniedEvent: "finals_tutor_chat_write_denied",
    deniedMessage: "Too many Tutor Chat write requests. Try again in a moment.",
  });
}

const guestStepDayWindowMs = 24 * 60 * 60 * 1000;

export async function admitGuestStepClaim(input: { clientIp?: string }) {
  const now = Date.now();
  const callId = crypto.randomUUID();
  const minuteWindowStart = Math.floor(now / windowMs) * windowMs;
  const minuteExpiresAt = minuteWindowStart + windowMs * 2;
  const dayWindowStart = Math.floor(now / guestStepDayWindowMs) * guestStepDayWindowMs;
  const dayExpiresAt = dayWindowStart + guestStepDayWindowMs * 2;
  const ipPerMinute = positiveLimit(config.FINALS_GUEST_STEPS_IP_PER_MINUTE, 30);
  const ipPerDay = positiveLimit(config.FINALS_GUEST_STEPS_IP_PER_DAY, 120);
  const trimmedIp = input.clientIp?.trim();
  const ipKey = trimmedIp ? await rateLimitDigest("guest-step-ip", trimmedIp, true) : undefined;
  const minuteKey = ipKey ? `guest-step-min:ip:${ipKey}` : "guest-step-min:ip:missing";
  const dayKey = ipKey ? `guest-step-day:ip:${ipKey}` : "guest-step-day:ip:missing";
  const minuteLimit = ipKey ? ipPerMinute : Math.min(10, ipPerMinute);
  const dayLimit = ipKey ? ipPerDay : Math.min(20, ipPerDay);

  const outcome = await admitRateScopes({
    callId,
    scopes: [
      {
        scope_key: minuteKey,
        limit: minuteLimit,
        window_start: minuteWindowStart,
        expires_at: minuteExpiresAt,
      },
      {
        scope_key: dayKey,
        limit: dayLimit,
        window_start: dayWindowStart,
        expires_at: dayExpiresAt,
      },
    ],
    now,
    windowStart: minuteWindowStart,
    expiresAt: minuteExpiresAt,
  });
  if (!outcome?.admitted) {
    const hitDay = outcome?.scope === dayKey;
    const retryAfter = hitDay
      ? Math.max(1, Math.ceil((dayWindowStart + guestStepDayWindowMs - now) / 1000))
      : Math.max(1, Math.ceil((minuteWindowStart + windowMs - now) / 1000));
    logWarn("finals_guest_step_claim_denied", {
      callId,
      pool: "anonymous",
      scope: ipKey ? "ip" : "ip-missing",
      window: hitDay ? "day" : "minute",
      retryAfter,
    });
    throw new FinalsError(
      hitDay
        ? "Daily guest AI exam step limit reached for this network. Try again tomorrow or sign in."
        : "Too many guest AI exam step requests. Try again in a moment.",
      429,
      { "Retry-After": String(retryAfter) },
    );
  }
}
