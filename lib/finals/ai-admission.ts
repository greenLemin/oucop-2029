import { config, db, FinalsError } from "./db";

export type AdmissionInput = { user: string; pool: string; clientIp?: string; unseededGuest?: boolean };
type Scope = { key: string; callsPerMinute: number; concurrent: number };

const windowMs = 60_000;
const activeMs = 135_000;
const encoder = new TextEncoder();

function limitFor(pool: string) {
  const anonymous = pool === "anonymous";
  return {
    callsPerMinute: Number(config[anonymous ? "FINALS_AI_ANON_PER_MINUTE" : "FINALS_AI_USER_PER_MINUTE"]) || (anonymous ? 120 : 180),
    concurrent: Number(config[anonymous ? "FINALS_AI_ANON_CONCURRENT" : "FINALS_AI_USER_CONCURRENT"]) || (anonymous ? 1 : 2),
  };
}

async function digest(namespace: string, value: string) {
  const secret =
    config.FINALS_RATE_LIMIT_KEY?.trim() ||
    config.OU_LITELLM_API_KEY?.trim() ||
    config.STUDY_AI_API_KEY?.trim();
  if (!secret) throw new FinalsError("Rate limiting unavailable.",503);
  const body = namespace + "\0" + value;
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(body)));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function scopesFor(input: AdmissionInput) {
  const userLimit = limitFor(input.pool);
  return {
    userKey: await digest("user", input.user),
    ipKey: input.clientIp ? await digest("ip", input.clientIp) : undefined,
    unseededIpKey: input.pool === "anonymous" && input.unseededGuest && input.clientIp
      ? await digest("anon-unseeded-ip", input.clientIp)
      : undefined,
    userLimit,
  };
}

export async function admitProviderCall(input: AdmissionInput) {
  const now = Date.now();
  const callId = crypto.randomUUID();
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const expiresAt = windowStart + windowMs * 2;
  const { userKey, ipKey, unseededIpKey, userLimit } = await scopesFor(input);
  const unseededLimit = input.pool === "anonymous" && input.unseededGuest ? {
    callsPerMinute: Math.min(userLimit.callsPerMinute, Number(config.FINALS_AI_ANON_UNSEEDED_PER_MINUTE) || 12),
    concurrent: Math.min(userLimit.concurrent, Number(config.FINALS_AI_ANON_UNSEEDED_CONCURRENT) || 1),
  } : undefined;
  const scopes: Scope[] = [
    { key: "user:" + userKey, callsPerMinute: userLimit.callsPerMinute, concurrent: userLimit.concurrent },
    ...(unseededLimit ? [{
      key: unseededIpKey ? "anon-unseeded-ip:" + unseededIpKey : "anon-unseeded-global",
      callsPerMinute: unseededLimit.callsPerMinute,
      concurrent: unseededLimit.concurrent,
    }] : []),
    ...(ipKey ? [{
      key: "ip:" + ipKey,
      callsPerMinute: Number(config.FINALS_AI_IP_PER_MINUTE) || 600,
      concurrent: Number(config.FINALS_AI_IP_CONCURRENT) || 48,
    }] : []),
    {
      key: "global",
      callsPerMinute: Number(config.FINALS_AI_GLOBAL_PER_MINUTE) || 1_200,
      concurrent: Number(config.FINALS_AI_GLOBAL_CONCURRENT) || 96,
    },
  ];
  await db().batch([
    db().prepare("DELETE FROM finals_ai_admissions WHERE expires_at<=?").bind(now),
    db().prepare("DELETE FROM finals_ai_active WHERE expires_at<=?").bind(now),
  ]);
  const statements = scopes.flatMap((scope) => [
    db().prepare(`INSERT INTO finals_ai_admissions(call_id,scope_key,window_start,expires_at)
      SELECT ?,?,?,? WHERE (
        SELECT COUNT(*) FROM finals_ai_admissions WHERE scope_key=? AND window_start=? AND expires_at>?
      )<?`).bind(callId, scope.key, windowStart, expiresAt, scope.key, windowStart, now, scope.callsPerMinute),
    db().prepare(`INSERT INTO finals_ai_active(call_id,scope_key,expires_at)
      SELECT ?,?,? WHERE (
        SELECT COUNT(*) FROM finals_ai_active WHERE scope_key=? AND expires_at>?
      )<?`).bind(callId, scope.key, now + activeMs, scope.key, now, scope.concurrent),
  ]);
  const results = await db().batch(statements);
  if (results.some((result) => Number(result.meta.changes ?? 0) !== 1)) {
    const failed = results.findIndex((result) => Number(result.meta.changes ?? 0) !== 1);
    console.warn("finals_ai_admission_denied", {
      scope: scopes[Math.floor(failed / 2)]?.key.split(":")[0],
      kind: failed % 2 === 0 ? "rate" : "concurrency",
    });
    await db().batch([
      db().prepare("DELETE FROM finals_ai_admissions WHERE call_id=?").bind(callId),
      db().prepare("DELETE FROM finals_ai_active WHERE call_id=?").bind(callId),
    ]);
    const retryAfter = Math.max(1, Math.ceil((windowStart + windowMs - now) / 1000));
    throw new FinalsError("AI capacity is busy. Try again in a moment.", 429, { "Retry-After": String(retryAfter) });
  }
  return callId;
}

export async function admitGuestThreadWrite(input: { user: string; clientIp?: string }) {
  const now = Date.now();
  const callId = crypto.randomUUID();
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const expiresAt = windowStart + windowMs * 2;
  const userKey = await digest("guest-thread-user", input.user);
  const ipKey = input.clientIp ? await digest("guest-thread-ip", input.clientIp) : undefined;
  const scopes = [
    {
      key: "guest-thread:user:" + userKey,
      callsPerMinute: Number(config.FINALS_GUEST_THREAD_USER_PER_MINUTE) || 6,
    },
    ...(ipKey ? [{
      key: "guest-thread:ip:" + ipKey,
      callsPerMinute: Number(config.FINALS_GUEST_THREAD_IP_PER_MINUTE) || 12,
    }] : []),
    {
      key: "guest-thread:global",
      callsPerMinute: Number(config.FINALS_GUEST_THREAD_GLOBAL_PER_MINUTE) || 120,
    },
  ];
  await db().prepare("DELETE FROM finals_ai_admissions WHERE expires_at<=?").bind(now).run();
  const statements = scopes.map((scope) =>
    db().prepare(`INSERT INTO finals_ai_admissions(call_id,scope_key,window_start,expires_at)
      SELECT ?,?,?,? WHERE (
        SELECT COUNT(*) FROM finals_ai_admissions WHERE scope_key=? AND window_start=? AND expires_at>?
      )<?`).bind(callId, scope.key, windowStart, expiresAt, scope.key, windowStart, now, scope.callsPerMinute),
  );
  const results = await db().batch(statements);
  if (results.some((result) => Number(result.meta.changes ?? 0) !== 1)) {
    const failed = results.findIndex((result) => Number(result.meta.changes ?? 0) !== 1);
    console.warn("finals_guest_thread_admission_denied", {
      scope: scopes[failed]?.key.split(":")[1] ?? "unknown",
    });
    await db().prepare("DELETE FROM finals_ai_admissions WHERE call_id=?").bind(callId).run();
    const retryAfter = Math.max(1, Math.ceil((windowStart + windowMs - now) / 1000));
    throw new FinalsError("Too many guest chats started. Try again in a moment or sign in.", 429, {
      "Retry-After": String(retryAfter),
    });
  }
}

export async function releaseProviderCall(callId: string) {
  let last: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await db().prepare("DELETE FROM finals_ai_active WHERE call_id=?").bind(callId).run();
      return;
    } catch (error) {
      last = error;
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
  throw last;
}
