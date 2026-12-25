import { guestQuotaLock } from "../chat/guest-limits";
import { encodeLeaseToken, leaseOwnerFromToken } from "./build-progress";
import type { LeaseOwner } from "./custom-types";
import { bucket, config, db, FinalsError } from "./db";

const stepLeaseMs = 110_000;
const stepTtlMs = 24 * 60 * 60 * 1000;
const maxResultBytes = 1_800_000;
const maxR2DeleteBatch = 1_000;
const defaultMaxStepsPerSession = 6;
const defaultMaxGlobalRows = 1_000;
const defaultMaxGlobalBytes = 256 * 1024 * 1024;
const encoder = new TextEncoder();

function configuredLimit(raw: string | undefined, fallback: number) {
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

export function guestStepsMaxPerSession() {
  return configuredLimit(config.FINALS_GUEST_STEPS_MAX_PER_SESSION, defaultMaxStepsPerSession);
}

export function guestStepsMaxGlobalRows() {
  return configuredLimit(config.FINALS_GUEST_STEPS_MAX_GLOBAL_ROWS, defaultMaxGlobalRows);
}

export function guestStepsMaxGlobalBytes() {
  return configuredLimit(config.FINALS_GUEST_STEPS_MAX_GLOBAL_BYTES, defaultMaxGlobalBytes);
}

async function digest(namespace: string, value: string) {
  const secret = config.FINALS_GUEST_SIGNING_KEY?.trim() || config.OU_LITELLM_API_KEY?.trim();
  if (!secret) throw new FinalsError("Guest signing unavailable.",503);
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(namespace + "\0" + value)));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function resultKey(sessionHash: string, buildId: string, stepId: string, generation: string) {
  return `guest-ai-steps/${sessionHash}/${buildId}/${stepId}-${generation}.json`;
}

async function deleteResults(keys: string[]) {
  const unique = [...new Set(keys.filter(Boolean))];
  if (!unique.length) return;
  for (let i = 0; i < unique.length; i += maxR2DeleteBatch) {
    await bucket().delete(unique.slice(i, i + maxR2DeleteBatch)).catch(() => undefined);
  }
}

function pruneExpiredStatement(now: number) {
  return db().prepare(`DELETE FROM finals_guest_steps
    WHERE expires_at<=? RETURNING result_key`)
    .bind(now);
}

function pruneBuildStatement(sessionHash: string, buildId: string, stepId: string, now: number) {
  return db().prepare(`DELETE FROM finals_guest_steps
    WHERE session_hash=? AND build_id=?
      AND (lease_token IS NULL OR lease_until<=?)
      AND step_id<>?
      AND step_id IN (
        SELECT step_id FROM finals_guest_steps
        WHERE session_hash=? AND build_id=? ORDER BY updated_at DESC,step_id DESC OFFSET 2
      ) RETURNING result_key`)
    .bind(sessionHash, buildId, now, stepId, sessionHash, buildId);
}

function pruneSessionStatement(sessionHash: string, buildId: string, stepId: string, maxPerSession: number, now: number) {
  return db().prepare(`DELETE FROM finals_guest_steps
    WHERE session_hash=?
      AND (lease_token IS NULL OR lease_until<=?)
      AND (build_id<>? OR step_id<>?)
      AND (build_id,step_id) IN (
        SELECT build_id,step_id FROM finals_guest_steps
        WHERE session_hash=? ORDER BY updated_at DESC,build_id DESC,step_id DESC OFFSET ?
      ) RETURNING result_key`)
    .bind(sessionHash, now, buildId, stepId, sessionHash, maxPerSession);
}

function pruneResultKeys(results: { results: Record<string, unknown>[] }[]) {
  return results
    .flatMap(({ results }) => results)
    .flatMap(({ result_key }) => typeof result_key === "string" && result_key ? [result_key] : []);
}

async function prune(sessionHash: string, buildId: string, stepId: string, now: number) {
  const maxPerSession = guestStepsMaxPerSession();
  const [expired, extraBuild, extraSession] = await db().batch<{ result_key: string | null }>([
    pruneExpiredStatement(now),
    pruneBuildStatement(sessionHash, buildId, stepId, now),
    pruneSessionStatement(sessionHash, buildId, stepId, maxPerSession, now),
  ]);
  await deleteResults(pruneResultKeys([expired, extraBuild, extraSession]));
}

export type GuestStepClaim =
  | { kind: "cached"; body: string }
  | { kind: "claimed"; leaseToken: string; resultKey: string }
  | { kind: "running"; retryAfterMs: number; leaseOwner: LeaseOwner }
  | { kind: "conflict" };

export async function claimGuestStep(input: {
  sessionId: string; buildId: string; stepId: string; operation: "advance" | "resume"; continuation: string;
  clientTabId?: string;
}): Promise<GuestStepClaim> {
  const now = Date.now();
  const sessionHash = await digest("guest-step-session", input.sessionId);
  const continuationHash = await digest("guest-step-continuation", input.continuation);
  const maxPerSession = guestStepsMaxPerSession();
  const maxGlobalRows = guestStepsMaxGlobalRows();
  const maxGlobalBytes = guestStepsMaxGlobalBytes();
  const [, expired, extraBuild, , existing, continuationMatch, extraSession] = await db().batch([
    guestQuotaLock(),
    pruneExpiredStatement(now),
    pruneBuildStatement(sessionHash, input.buildId, input.stepId, now),
    db().prepare(`INSERT INTO finals_guest_steps
      (session_hash,build_id,step_id,operation,continuation_hash,lease_until,expires_at,updated_at)
      SELECT ?,?,?,?,?,0,?,?
      WHERE (SELECT COUNT(*) FROM finals_guest_steps WHERE expires_at>?)<?
        AND (SELECT COALESCE(SUM(COALESCE(result_bytes,0)),0) FROM finals_guest_steps WHERE expires_at>?)<?
      ON CONFLICT DO NOTHING`)
      .bind(
        sessionHash, input.buildId, input.stepId, input.operation, continuationHash, now + stepTtlMs, now,
        now, maxGlobalRows,
        now, maxGlobalBytes,
      ),
    db().prepare(`SELECT operation,continuation_hash,lease_token,lease_until,result_key
      FROM finals_guest_steps WHERE session_hash=? AND build_id=? AND step_id=?`)
      .bind(sessionHash, input.buildId, input.stepId),
    db().prepare(`SELECT 1 AS found FROM finals_guest_steps
      WHERE session_hash=? AND build_id=? AND continuation_hash=? LIMIT 1`)
      .bind(sessionHash, input.buildId, continuationHash),
    pruneSessionStatement(sessionHash, input.buildId, input.stepId, maxPerSession, now),
  ]);
  await deleteResults(pruneResultKeys([expired, extraBuild, extraSession]));
  const row = existing.results[0] as {
    operation: string; continuation_hash: string; lease_token: string | null; lease_until: number; result_key: string | null;
  } | undefined;
  if (!row) {
    if (continuationMatch.results.length > 0) return { kind: "conflict" };
    throw new FinalsError("Guest AI exam storage is temporarily busy. Try again shortly or sign in.", 429);
  }
  if (row.operation !== input.operation || row.continuation_hash !== continuationHash) return { kind: "conflict" };
  if (row.result_key) {
    const object = await bucket().get(row.result_key);
    return object ? { kind: "cached", body: await object.text() } : { kind: "conflict" };
  }
  if (row.lease_token && row.lease_until > now) {
    return {
      kind: "running",
      retryAfterMs: Math.max(250, row.lease_until - now),
      leaseOwner: leaseOwnerFromToken(row.lease_token, input.clientTabId),
    };
  }
  const leaseToken = encodeLeaseToken(input.clientTabId);
  const claimed = await db().prepare(`UPDATE finals_guest_steps
    SET lease_token=?,lease_until=?,updated_at=?
    WHERE session_hash=? AND build_id=? AND step_id=? AND result_key IS NULL
      AND (lease_token IS NULL OR lease_until<=?)`)
    .bind(leaseToken, now + stepLeaseMs, now, sessionHash, input.buildId, input.stepId, now).run();
  if (Number(claimed.meta.changes ?? 0) !== 1) {
    const current = await db().prepare(`SELECT lease_token,lease_until FROM finals_guest_steps
      WHERE session_hash=? AND build_id=? AND step_id=?`)
      .bind(sessionHash, input.buildId, input.stepId).first<{ lease_token: string | null; lease_until: number }>();
    return {
      kind: "running",
      retryAfterMs: current?.lease_until && current.lease_until > now ? Math.max(250, current.lease_until - now) : 750,
      leaseOwner: leaseOwnerFromToken(current?.lease_token, input.clientTabId),
    };
  }
  return {
    kind: "claimed",
    leaseToken,
    resultKey: resultKey(sessionHash, input.buildId, input.stepId, crypto.randomUUID()),
  };
}

export async function completeGuestStep(input: {
  sessionId: string; buildId: string; stepId: string; leaseToken: string; resultKey: string; body: string;
}) {
  const bytes = encoder.encode(input.body).byteLength;
  if (bytes > maxResultBytes) throw new FinalsError("This guest step is too large to save.", 413);
  const maxGlobalRows = guestStepsMaxGlobalRows();
  const maxGlobalBytes = guestStepsMaxGlobalBytes();
  if (bytes > maxGlobalBytes)
    throw new FinalsError("Guest AI exam storage is temporarily busy. Try again shortly or sign in.", 429);
  const sessionHash = await digest("guest-step-session", input.sessionId);
  const now = Date.now();
  await bucket().put(input.resultKey, input.body, {
    httpMetadata: { contentType: "application/json" },
    customMetadata: { expiresAt: String(now + stepTtlMs) },
  });
  const [, expired, result, current] = await db().batch([
    guestQuotaLock(),
    db().prepare(`DELETE FROM finals_guest_steps WHERE expires_at<=? RETURNING result_key`).bind(now),
    db().prepare(`UPDATE finals_guest_steps
      SET result_key=?,result_bytes=?,lease_token=NULL,lease_until=0,updated_at=?
      WHERE session_hash=? AND build_id=? AND step_id=? AND lease_token=? AND result_key IS NULL
        AND (SELECT COUNT(*) FROM finals_guest_steps WHERE expires_at>?)<=?
        AND (SELECT COALESCE(SUM(COALESCE(result_bytes,0)),0) FROM finals_guest_steps WHERE expires_at>?)+?<=?`)
      .bind(
        input.resultKey, bytes, now, sessionHash, input.buildId, input.stepId, input.leaseToken,
        now, maxGlobalRows,
        now, bytes, maxGlobalBytes,
      ),
    db().prepare(`SELECT lease_token FROM finals_guest_steps
      WHERE session_hash=? AND build_id=? AND step_id=?`)
      .bind(sessionHash, input.buildId, input.stepId),
  ]);
  await deleteResults(
    (expired.results as { result_key: string | null }[])
      .flatMap(({ result_key }) => result_key ? [result_key] : []),
  );
  if (Number(result.meta.changes ?? 0) !== 1) {
    await bucket().delete(input.resultKey).catch(() => undefined);
    const holder = (current.results[0] as { lease_token: string | null } | undefined)?.lease_token;
    if (holder === input.leaseToken)
      throw new FinalsError("Guest AI exam storage is temporarily busy. Try again shortly or sign in.", 429);
    return false;
  }
  await prune(sessionHash, input.buildId, input.stepId, Date.now());
  return true;
}

export async function releaseGuestStep(input: {
  sessionId: string; buildId: string; stepId: string; leaseToken: string;
}) {
  const sessionHash = await digest("guest-step-session", input.sessionId);
  await db().prepare(`DELETE FROM finals_guest_steps
    WHERE session_hash=? AND build_id=? AND step_id=? AND lease_token=? AND result_key IS NULL`)
    .bind(sessionHash, input.buildId, input.stepId, input.leaseToken).run();
}

export async function deleteGuestStepResults(sessionId: string, buildId: string) {
  const sessionHash = await digest("guest-step-session", sessionId);
  const rows = await db().prepare("SELECT result_key FROM finals_guest_steps WHERE session_hash=? AND build_id=?")
    .bind(sessionHash, buildId).all<{ result_key: string | null }>();
  await deleteResults(rows.results.flatMap(({ result_key }) => result_key ? [result_key] : []));
  await db().prepare("DELETE FROM finals_guest_steps WHERE session_hash=? AND build_id=?").bind(sessionHash, buildId).run();
}
