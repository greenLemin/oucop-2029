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
    callsPerMinute: positiveLimit(
      config[
        anonymous ? "FINALS_AI_ANON_PER_MINUTE" : "FINALS_AI_USER_PER_MINUTE"
      ],
      anonymous ? 120 : 180,
    ),
    concurrent: positiveLimit(
      config[
        anonymous ? "FINALS_AI_ANON_CONCURRENT" : "FINALS_AI_USER_CONCURRENT"
      ],
      anonymous ? 1 : 2,
    ),
  };
}

export async function rateLimitDigest(
  namespace: string,
  value: string,
  allowGuestSigningKey = false,
) {
  const secret =
    config.FINALS_RATE_LIMIT_KEY?.trim() ||
    config.OU_LITELLM_API_KEY?.trim() ||
    (allowGuestSigningKey
      ? config.FINALS_GUEST_SIGNING_KEY?.trim()
      : undefined);
  if (!secret) throw new FinalsError("Rate limiting unavailable.", 503);
  const body = namespace + "\0" + value;
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const bytes = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, encoder.encode(body)),
  );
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
  const anonIpBasePerMinute = positiveLimit(
    config.FINALS_AI_ANON_IP_PER_MINUTE,
    30,
  );
  const anonIpBaseConcurrent = positiveLimit(
    config.FINALS_AI_ANON_IP_CONCURRENT,
    2,
  );
  const anonIpScope = anonymous
    ? ipKey
      ? "anon-ip:" + ipKey
      : "anon-ip:missing"
    : null;
  const anonIpPerMinute = anonymous
    ? ipKey
      ? anonIpBasePerMinute
      : Math.min(10, anonIpBasePerMinute)
    : null;
  const anonIpConcurrent = anonymous
    ? ipKey
      ? anonIpBaseConcurrent
      : Math.min(1, anonIpBaseConcurrent)
    : null;
  const anonGlobalPerMinute = anonymous
    ? positiveLimit(config.FINALS_AI_ANON_GLOBAL_PER_MINUTE, 240)
    : null;
  const anonGlobalConcurrent = anonymous
    ? positiveLimit(config.FINALS_AI_ANON_GLOBAL_CONCURRENT, 16)
    : null;
  const ipPerMinute = ipKey
    ? positiveLimit(config.FINALS_AI_IP_PER_MINUTE, 600)
    : null;
  const ipConcurrent = ipKey
    ? positiveLimit(config.FINALS_AI_IP_CONCURRENT, 48)
    : null;
  const globalPerMinute = positiveLimit(
    config.FINALS_AI_GLOBAL_PER_MINUTE,
    1_200,
  );
  const globalConcurrent = positiveLimit(
    config.FINALS_AI_GLOBAL_CONCURRENT,
    96,
  );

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
  const outcome = data as {
    admitted?: boolean;
    scope?: string;
    kind?: string;
  } | null;
  if (!outcome?.admitted) {
    console.warn("finals_ai_admission_denied", {
      scope: outcome?.scope ?? "unknown",
      kind: outcome?.kind ?? "unknown",
    });
    const retryAfter = Math.max(
      1,
      Math.ceil((windowStart + windowMs - now) / 1000),
    );
    throw new FinalsError("AI capacity is busy. Try again in a moment.", 429, {
      "Retry-After": String(retryAfter),
    });
  }
  return callId;
}

export async function releaseProviderCall(callId: string) {
  let last: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await db()
        .prepare("DELETE FROM finals_ai_active WHERE call_id=?")
        .bind(callId)
        .run();
      return;
    } catch (error) {
      last = error;
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
  throw last;
}

export async function admitGuestChatWrite(input: {
  user: string;
  clientIp?: string;
}) {
  const now = Date.now();
  const callId = crypto.randomUUID();
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const expiresAt = windowStart + windowMs * 2;
  const userKey = await rateLimitDigest("chat-write-user", input.user);
  const clientIp = input.clientIp?.trim();
  const ipKey = clientIp
    ? await rateLimitDigest("chat-write-ip", clientIp)
    : undefined;
  const ipLimit = positiveLimit(
    config.FINALS_GUEST_CHAT_WRITES_IP_PER_MINUTE,
    30,
  );
  const scopes = [
    {
      key: "chat-write:user:" + userKey,
      perMinute: positiveLimit(
        config.FINALS_GUEST_CHAT_WRITES_USER_PER_MINUTE,
        20,
      ),
    },
    ipKey
      ? {
          key: "chat-write:ip:" + ipKey,
          perMinute: ipLimit,
        }
      : {
          key: "chat-write:ip:missing",
          perMinute: Math.min(10, ipLimit),
        },
    {
      key: "chat-write:global",
      perMinute: positiveLimit(
        config.FINALS_GUEST_CHAT_WRITES_GLOBAL_PER_MINUTE,
        120,
      ),
    },
  ];
  await db()
    .prepare("DELETE FROM finals_ai_admissions WHERE expires_at<=?")
    .bind(now)
    .run();
  const statements = scopes.map((scope) =>
    db()
      .prepare(
        `INSERT INTO finals_ai_admissions(call_id,scope_key,window_start,expires_at)
      SELECT ?,?,?,? WHERE (
        SELECT COUNT(*) FROM finals_ai_admissions WHERE scope_key=? AND window_start=? AND expires_at>?
      )<?`,
      )
      .bind(
        callId,
        scope.key,
        windowStart,
        expiresAt,
        scope.key,
        windowStart,
        now,
        scope.perMinute,
      ),
  );
  const results = await db().batch(statements);
  if (results.some((result) => Number(result.meta.changes ?? 0) !== 1)) {
    const failed = results.findIndex(
      (result) => Number(result.meta.changes ?? 0) !== 1,
    );
    console.warn("finals_guest_chat_write_denied", {
      scope: scopes[failed]?.key.split(":")[1],
    });
    await db()
      .prepare("DELETE FROM finals_ai_admissions WHERE call_id=?")
      .bind(callId)
      .run();
    const retryAfter = Math.max(
      1,
      Math.ceil((windowStart + windowMs - now) / 1000),
    );
    throw new FinalsError(
      "Too many guest tutor write requests. Try again in a moment.",
      429,
      {
        "Retry-After": String(retryAfter),
      },
    );
  }
}
