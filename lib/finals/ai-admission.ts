import { database } from "@/db";
import { config, db, FinalsError } from "./db";

export type AdmissionInput = { user: string; pool: string; clientIp?: string };

const windowMs = 60_000;
const activeMs = 135_000;
const encoder = new TextEncoder();

function positiveLimit(raw: string | undefined, fallback: number) {
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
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
  });
  if (error) {
    console.error("admit_ai_call", error.code);
    throw Error(error.message);
  }
  const outcome = data as { admitted?: boolean; scope?: string; kind?: string } | null;
  if (!outcome?.admitted) {
    console.warn("finals_ai_admission_denied", {
      scope: outcome?.scope ?? "unknown",
      kind: outcome?.kind ?? "unknown",
    });
    const retryAfter = Math.max(1, Math.ceil((windowStart + windowMs - now) / 1000));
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
        console.error("release_ai_call", error.code);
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

async function admitChatWrite(options: {
  user: string;
  clientIp?: string;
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
  const scopes = [
    {
      key: `${options.namespacePrefix}:user:${userKey}`,
      perMinute: options.userPerMinute,
    },
    ipKey
      ? {
          key: `${options.namespacePrefix}:ip:${ipKey}`,
          perMinute: options.ipPerMinute,
        }
      : {
          key: options.missingIpScopeKey,
          perMinute: Math.min(options.missingIpCap, options.ipPerMinute),
        },
    {
      key: `${options.namespacePrefix}:global`,
      perMinute: options.globalPerMinute,
    },
  ];
  const statements = [
    db().prepare("DELETE FROM finals_ai_admissions WHERE expires_at<=?").bind(now),
    ...scopes.map((scope) =>
      db().prepare(`INSERT INTO finals_ai_admissions(call_id,scope_key,window_start,expires_at)
        SELECT ?,?,?,? WHERE (
          SELECT COUNT(*) FROM finals_ai_admissions WHERE scope_key=? AND window_start=? AND expires_at>?
        )<?`).bind(callId, scope.key, windowStart, expiresAt, scope.key, windowStart, now, scope.perMinute),
    ),
  ];
  const results = (await db().batch(statements)).slice(1);
  if (results.some((result) => Number(result.meta.changes ?? 0) !== 1)) {
    const failed = results.findIndex((result) => Number(result.meta.changes ?? 0) !== 1);
    console.warn(options.deniedEvent, {
      scope: scopes[failed]?.key.split(":")[1],
    });
    await db().prepare("DELETE FROM finals_ai_admissions WHERE call_id=?").bind(callId).run();
    const retryAfter = Math.max(1, Math.ceil((windowStart + windowMs - now) / 1000));
    throw new FinalsError(options.deniedMessage, 429, {
      "Retry-After": String(retryAfter),
    });
  }
}

export async function admitGuestChatWrite(input: { user: string; clientIp?: string }) {
  await admitChatWrite({
    user: input.user,
    clientIp: input.clientIp,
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
  const dayExpiresAt = now + guestStepDayWindowMs;
  const ipPerMinute = positiveLimit(config.FINALS_GUEST_STEPS_IP_PER_MINUTE, 30);
  const ipPerDay = positiveLimit(config.FINALS_GUEST_STEPS_IP_PER_DAY, 120);
  const trimmedIp = input.clientIp?.trim();
  const ipKey = trimmedIp ? await rateLimitDigest("guest-step-ip", trimmedIp, true) : undefined;
  const minuteKey = ipKey ? `guest-step-min:ip:${ipKey}` : "guest-step-min:ip:missing";
  const dayKey = ipKey ? `guest-step-day:ip:${ipKey}` : "guest-step-day:ip:missing";
  const minuteLimit = ipKey ? ipPerMinute : Math.min(10, ipPerMinute);
  const dayLimit = ipKey ? ipPerDay : Math.min(20, ipPerDay);

  const results = await db().batch([
    db().prepare("DELETE FROM finals_ai_admissions WHERE expires_at<=?").bind(now),
    db().prepare(`INSERT INTO finals_ai_admissions(call_id,scope_key,window_start,expires_at)
      SELECT ?,scope_key,window_start,expires_at FROM (
        SELECT ? AS scope_key, ? AS window_start, ? AS expires_at
        UNION ALL
        SELECT ?, ?, ?
      ) AS scopes
      WHERE (SELECT COUNT(*) FROM finals_ai_admissions WHERE scope_key=? AND window_start=? AND expires_at>?)<?
        AND (SELECT COUNT(*) FROM finals_ai_admissions WHERE scope_key=? AND window_start=0 AND expires_at>?)<?`)
      .bind(
        callId,
        minuteKey, minuteWindowStart, minuteExpiresAt,
        dayKey, 0, dayExpiresAt,
        minuteKey, minuteWindowStart, now, minuteLimit,
        dayKey, now, dayLimit,
      ),
  ]);
  if (Number(results[1]?.meta.changes ?? 0) !== 2) {
    const dayStatus = await db()
      .prepare("SELECT COUNT(*) AS count, MIN(expires_at) AS oldest FROM finals_ai_admissions WHERE scope_key=? AND window_start=0 AND expires_at>?")
      .bind(dayKey, now)
      .first<{ count: number; oldest: number | null }>();
    const hitDay = Number(dayStatus?.count ?? 0) >= dayLimit;
    const retryAfter = hitDay
      ? Math.max(1, Math.ceil(((dayStatus?.oldest ?? now + guestStepDayWindowMs) - now) / 1000))
      : Math.max(1, Math.ceil((minuteWindowStart + windowMs - now) / 1000));
    console.warn("finals_guest_step_claim_denied", {
      scope: ipKey ? "ip" : "ip-missing",
      window: hitDay ? "day" : "minute",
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
