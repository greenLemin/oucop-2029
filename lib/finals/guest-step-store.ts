import { bucket, config, db, FinalsError } from "./db";

const stepLeaseMs = 110_000;
const stepTtlMs = 24 * 60 * 60 * 1000;
const maxResultBytes = 1_800_000;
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

async function deleteResults(keys: string[]) {
  await Promise.all(keys.filter(Boolean).map((key) => bucket().delete(key).catch(() => undefined)));
}

function pruneStatements(sessionHash: string, buildId: string, now: number) {
  return [
    db().prepare(`DELETE FROM finals_guest_steps
      WHERE session_hash=? AND build_id=? AND expires_at<=?
      RETURNING result_key`).bind(sessionHash, buildId, now),
    db().prepare(`DELETE FROM finals_guest_steps
      WHERE session_hash=? AND build_id=? AND step_id IN (
        SELECT step_id FROM finals_guest_steps
        WHERE session_hash=? AND build_id=?
        ORDER BY updated_at DESC,step_id DESC OFFSET 2
      )
      RETURNING result_key`).bind(sessionHash, buildId, sessionHash, buildId),
  ];
}

function prunedKeysFrom(...results: Array<{ results: Array<{ result_key?: unknown }> }>) {
  return results.flatMap((result) =>
    result.results.flatMap(({ result_key }) =>
      typeof result_key === "string" && result_key ? [result_key] : [],
    ),
  );
}

export type GuestStepClaim =
  | { kind: "cached"; body: string }
  | { kind: "claimed"; leaseToken: string; resultKey: string }
  | { kind: "running"; retryAfterMs: number }
  | { kind: "conflict" };

type GuestStepRow = {
  operation: string;
  continuation_hash: string;
  lease_token: string | null;
  lease_until: number;
  result_key: string | null;
};

export async function claimGuestStep(input: {
  sessionId: string; buildId: string; stepId: string; operation: "advance" | "resume"; continuation: string;
}): Promise<GuestStepClaim> {
  const now = Date.now();
  const sessionHash = await digest("guest-step-session", input.sessionId);
  const continuationHash = await digest("guest-step-continuation", input.continuation);
  const leaseToken = crypto.randomUUID();
  const [expiredRes, extraRes, , claimRes, rowRes] = await db().batch([
    ...pruneStatements(sessionHash, input.buildId, now),
    db().prepare(`INSERT INTO finals_guest_steps
      (session_hash,build_id,step_id,operation,continuation_hash,lease_until,expires_at,updated_at)
      VALUES (?,?,?,?,?,0,?,?) ON CONFLICT DO NOTHING`)
      .bind(sessionHash, input.buildId, input.stepId, input.operation, continuationHash, now + stepTtlMs, now),
    db().prepare(`UPDATE finals_guest_steps
      SET lease_token=?,lease_until=?,updated_at=?
      WHERE session_hash=? AND build_id=? AND step_id=?
        AND operation=? AND continuation_hash=? AND result_key IS NULL
        AND (lease_token IS NULL OR lease_until<=?)`)
      .bind(leaseToken, now + stepLeaseMs, now, sessionHash, input.buildId, input.stepId, input.operation, continuationHash, now),
    db().prepare(`SELECT operation,continuation_hash,lease_token,lease_until,result_key
      FROM finals_guest_steps WHERE session_hash=? AND build_id=? AND step_id=?`)
      .bind(sessionHash, input.buildId, input.stepId),
  ]);
  await deleteResults(prunedKeysFrom(expiredRes, extraRes));
  if (Number(claimRes.meta.changes ?? 0) === 1)
    return { kind: "claimed", leaseToken, resultKey: resultKey(sessionHash, input.buildId, input.stepId) };
  const row = rowRes.results[0] as GuestStepRow | undefined;
  if (!row || row.operation !== input.operation || row.continuation_hash !== continuationHash) return { kind: "conflict" };
  if (row.result_key) {
    const object = await bucket().get(row.result_key);
    return object ? { kind: "cached", body: await object.text() } : { kind: "conflict" };
  }
  if (row.lease_token && Number(row.lease_until) > now)
    return { kind: "running", retryAfterMs: Math.max(250, Number(row.lease_until) - now) };
  return { kind: "running", retryAfterMs: 750 };
}

export async function completeGuestStep(input: {
  sessionId: string; buildId: string; stepId: string; leaseToken: string; resultKey: string; body: string;
}) {
  const bytes = encoder.encode(input.body).byteLength;
  if (bytes > maxResultBytes) throw new FinalsError("This guest step is too large to save.", 413);
  const sessionHash = await digest("guest-step-session", input.sessionId);
  const now = Date.now();
  await bucket().put(input.resultKey, input.body, {
    httpMetadata: { contentType: "application/json" },
    customMetadata: { expiresAt: String(now + stepTtlMs) },
  });
  const [result, expiredRes, extraRes] = await db().batch([
    db().prepare(`UPDATE finals_guest_steps
      SET result_key=?,result_bytes=?,lease_token=NULL,lease_until=0,updated_at=?
      WHERE session_hash=? AND build_id=? AND step_id=? AND lease_token=?`)
      .bind(input.resultKey, bytes, now, sessionHash, input.buildId, input.stepId, input.leaseToken),
    ...pruneStatements(sessionHash, input.buildId, now),
  ]);
  const prunedKeys = prunedKeysFrom(expiredRes, extraRes);
  if (Number(result.meta.changes ?? 0) !== 1) {
    await deleteResults([input.resultKey, ...prunedKeys]);
    return false;
  }
  await deleteResults(prunedKeys);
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
  const rows = await db().prepare("SELECT result_key FROM finals_guest_steps WHERE session_hash=? AND build_id=?")
    .bind(sessionHash, buildId).all<{ result_key: string | null }>();
  await deleteResults(rows.results.flatMap(({ result_key }) => result_key ? [result_key] : []));
  await db().prepare("DELETE FROM finals_guest_steps WHERE session_hash=? AND build_id=?").bind(sessionHash, buildId).run();
}
