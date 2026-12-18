import { bucket, config, db, FinalsError } from "./db";

const stepLeaseMs = 110_000;
const stepTtlMs = 24 * 60 * 60 * 1000;
const maxResultBytes = 1_800_000;
const deleteBatchSize = 1_000;
const rowDeleteBatchSize = 200;
const encoder = new TextEncoder();

async function digest(namespace: string, value: string) {
  const secret = config.FINALS_GUEST_SIGNING_KEY?.trim() || config.OU_LITELLM_API_KEY?.trim();
  if (!secret) throw new FinalsError("Guest signing unavailable.",503);
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(namespace + "\0" + value)));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function resultKey(sessionHash: string, buildId: string, stepId: string) {
  return `guest-ai-steps/${sessionHash}/${buildId}/${stepId}.json`;
}

async function deleteResults(keys: string[]): Promise<Set<string>> {
  const unique = [...new Set(keys.filter(Boolean))];
  const deleted = new Set<string>();
  for (let i = 0; i < unique.length; i += deleteBatchSize) {
    const chunk = unique.slice(i, i + deleteBatchSize);
    try {
      await bucket().delete(chunk);
      for (const key of chunk) deleted.add(key);
    } catch {
      // Leave failed keys intact in the database so the next prune or sweep retries cleanup.
    }
  }
  return deleted;
}

async function deleteStepRows(sessionHash: string, buildId: string, stepIds: string[], now?: number) {
  for (let i = 0; i < stepIds.length; i += rowDeleteBatchSize) {
    const chunk = stepIds.slice(i, i + rowDeleteBatchSize);
    const placeholders = chunk.map(() => "?").join(",");
    if (now === undefined) {
      await db().prepare(`DELETE FROM finals_guest_steps
        WHERE session_hash=? AND build_id=? AND step_id IN (${placeholders})`)
        .bind(sessionHash, buildId, ...chunk).run();
    } else {
      await db().prepare(`DELETE FROM finals_guest_steps
        WHERE session_hash=? AND build_id=? AND step_id IN (${placeholders})
          AND (lease_token IS NULL OR lease_until<=?)`)
        .bind(sessionHash, buildId, ...chunk, now).run();
    }
  }
}

async function prune(sessionHash: string, buildId: string, now: number) {
  const expired = await db().prepare(`SELECT step_id,result_key FROM finals_guest_steps
    WHERE session_hash=? AND build_id=? AND expires_at<=?
      AND (lease_token IS NULL OR lease_until<=?)`)
    .bind(sessionHash, buildId, now, now).all<{ step_id: string; result_key: string | null }>();
  if (expired.results.length > 0) {
    const deletedExpired = await deleteResults(expired.results.flatMap(({ result_key }) => result_key ? [result_key] : []));
    const expiredStepIds = expired.results
      .filter(({ result_key }) => !result_key || deletedExpired.has(result_key))
      .map(({ step_id }) => step_id);
    await deleteStepRows(sessionHash, buildId, expiredStepIds, now);
  }
  const extra = await db().prepare(`SELECT step_id,result_key FROM finals_guest_steps
    WHERE session_hash=? AND build_id=? AND result_key IS NOT NULL
      AND (lease_token IS NULL OR lease_until<=?)
    ORDER BY updated_at DESC,step_id DESC OFFSET 2`)
    .bind(sessionHash, buildId, now).all<{ step_id: string; result_key: string | null }>();
  if (extra.results.length > 0) {
    const deletedExtra = await deleteResults(extra.results.flatMap(({ result_key }) => result_key ? [result_key] : []));
    const extraStepIds = extra.results
      .filter(({ result_key }) => Boolean(result_key && deletedExtra.has(result_key)))
      .map(({ step_id }) => step_id);
    await deleteStepRows(sessionHash, buildId, extraStepIds, now);
  }
}

export type GuestStepClaim =
  | { kind: "cached"; body: string }
  | { kind: "claimed"; leaseToken: string; resultKey: string }
  | { kind: "running"; retryAfterMs: number }
  | { kind: "conflict" };

export async function claimGuestStep(input: {
  sessionId: string; buildId: string; stepId: string; operation: "advance" | "resume"; continuation: string;
}): Promise<GuestStepClaim> {
  const now = Date.now();
  const sessionHash = await digest("guest-step-session", input.sessionId);
  const continuationHash = await digest("guest-step-continuation", input.continuation);
  await prune(sessionHash, input.buildId, now);
  await db().prepare(`INSERT INTO finals_guest_steps
    (session_hash,build_id,step_id,operation,continuation_hash,lease_until,expires_at,updated_at)
    VALUES (?,?,?,?,?,0,?,?) ON CONFLICT DO NOTHING`)
    .bind(sessionHash, input.buildId, input.stepId, input.operation, continuationHash, now + stepTtlMs, now).run();
  const row = await db().prepare(`SELECT operation,continuation_hash,lease_token,lease_until,result_key
    FROM finals_guest_steps WHERE session_hash=? AND build_id=? AND step_id=?`)
    .bind(sessionHash, input.buildId, input.stepId).first<{
      operation: string; continuation_hash: string; lease_token: string | null; lease_until: number; result_key: string | null;
    }>();
  if (!row || row.operation !== input.operation || row.continuation_hash !== continuationHash) return { kind: "conflict" };
  if (row.result_key) {
    const object = await bucket().get(row.result_key);
    return object ? { kind: "cached", body: await object.text() } : { kind: "conflict" };
  }
  if (row.lease_token && row.lease_until > now)
    return { kind: "running", retryAfterMs: Math.max(250, row.lease_until - now) };
  const leaseToken = crypto.randomUUID();
  const claimed = await db().prepare(`UPDATE finals_guest_steps
    SET lease_token=?,lease_until=?,updated_at=?
    WHERE session_hash=? AND build_id=? AND step_id=? AND result_key IS NULL
      AND (lease_token IS NULL OR lease_until<=?)`)
    .bind(leaseToken, now + stepLeaseMs, now, sessionHash, input.buildId, input.stepId, now).run();
  if (Number(claimed.meta.changes ?? 0) !== 1) return { kind: "running", retryAfterMs: 750 };
  return { kind: "claimed", leaseToken, resultKey: resultKey(sessionHash, input.buildId, input.stepId) };
}

export async function completeGuestStep(input: {
  sessionId: string; buildId: string; stepId: string; leaseToken: string; resultKey: string; body: string;
}) {
  const bytes = encoder.encode(input.body).byteLength;
  if (bytes > maxResultBytes) throw new FinalsError("This guest step is too large to save.", 413);
  const sessionHash = await digest("guest-step-session", input.sessionId);
  await bucket().put(input.resultKey, input.body, {
    httpMetadata: { contentType: "application/json" },
    customMetadata: { expiresAt: String(Date.now() + stepTtlMs) },
  });
  const result = await db().prepare(`UPDATE finals_guest_steps
    SET result_key=?,result_bytes=?,lease_token=NULL,lease_until=0,updated_at=?
    WHERE session_hash=? AND build_id=? AND step_id=? AND lease_token=?`)
    .bind(input.resultKey, bytes, Date.now(), sessionHash, input.buildId, input.stepId, input.leaseToken).run();
  if (Number(result.meta.changes ?? 0) !== 1) {
    await bucket().delete(input.resultKey).catch(() => undefined);
    return false;
  }
  await prune(sessionHash, input.buildId, Date.now());
  return true;
}

export async function releaseGuestStep(input: {
  sessionId: string; buildId: string; stepId: string; leaseToken: string;
}) {
  const sessionHash = await digest("guest-step-session", input.sessionId);
  await db().prepare(`UPDATE finals_guest_steps SET lease_token=NULL,lease_until=0,updated_at=?
    WHERE session_hash=? AND build_id=? AND step_id=? AND lease_token=?`)
    .bind(Date.now(), sessionHash, input.buildId, input.stepId, input.leaseToken).run();
}

export async function deleteGuestStepResults(sessionId: string, buildId: string) {
  const sessionHash = await digest("guest-step-session", sessionId);
  const rows = await db().prepare("SELECT step_id,result_key FROM finals_guest_steps WHERE session_hash=? AND build_id=?")
    .bind(sessionHash, buildId).all<{ step_id: string; result_key: string | null }>();
  const deletedKeys = await deleteResults(rows.results.flatMap(({ result_key }) => result_key ? [result_key] : []));
  const deletableStepIds = rows.results
    .filter(({ result_key }) => !result_key || deletedKeys.has(result_key))
    .map(({ step_id }) => step_id);
  if (deletableStepIds.length === rows.results.length) {
    await db().prepare("DELETE FROM finals_guest_steps WHERE session_hash=? AND build_id=?").bind(sessionHash, buildId).run();
  } else {
    await deleteStepRows(sessionHash, buildId, deletableStepIds);
  }
}
