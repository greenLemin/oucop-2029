import { guestQuotaLock } from "../chat/guest-limits";
import { encodeLeaseToken, leaseOwnerFromToken } from "./build-progress";
import type { LeaseOwner } from "./custom-types";
import { bucket, config, db, FinalsError } from "./db";

const stepLeaseMs = 110_000;
const stepTtlMs = 24 * 60 * 60 * 1000;
const maxResultBytes = 1_800_000;
const maxR2DeleteBatch = 1_000;
const maxExpiredPruneBatch = 200;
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

function signingSecrets() {
  const primary = config.FINALS_GUEST_SIGNING_KEY?.trim();
  if (!primary) throw new FinalsError("Guest signing unavailable.", 503);
  const previous = config.FINALS_GUEST_SIGNING_KEY_PREVIOUS?.trim();
  return previous && previous !== primary ? [primary, previous] : [primary];
}

async function digestWith(secret: string, namespace: string, value: string) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(namespace + "\0" + value)));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

type HashVariants = { primary: string; previous: string | null; all: string[] };

async function digestVariants(namespace: string, value: string): Promise<HashVariants> {
  const secrets = signingSecrets();
  const primary = await digestWith(secrets[0], namespace, value);
  const previous = secrets[1] ? await digestWith(secrets[1], namespace, value) : null;
  return {
    primary,
    previous: previous && previous !== primary ? previous : null,
    all: previous && previous !== primary ? [primary, previous] : [primary],
  };
}

function placeholders(count: number) {
  return Array.from({ length: count }, () => "?").join(",");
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
    WHERE (session_hash, build_id, step_id) IN (
      SELECT session_hash, build_id, step_id FROM finals_guest_steps
      WHERE expires_at<=? ORDER BY expires_at ASC LIMIT ?
    ) RETURNING result_key`)
    .bind(now, maxExpiredPruneBatch);
}

function pruneBuildStatement(sessionHashes: string[], buildId: string, stepId: string, now: number) {
  const sessionIn = placeholders(sessionHashes.length);
  return db().prepare(`DELETE FROM finals_guest_steps
    WHERE session_hash IN (${sessionIn}) AND build_id=?
      AND (lease_token IS NULL OR lease_until<=?)
      AND step_id<>?
      AND step_id IN (
        SELECT step_id FROM finals_guest_steps
        WHERE session_hash IN (${sessionIn}) AND build_id=? ORDER BY updated_at DESC,step_id DESC OFFSET 2
      ) RETURNING result_key`)
    .bind(...sessionHashes, buildId, now, stepId, ...sessionHashes, buildId);
}

function pruneSessionStatement(sessionHashes: string[], buildId: string, stepId: string, maxPerSession: number, now: number) {
  const sessionIn = placeholders(sessionHashes.length);
  return db().prepare(`DELETE FROM finals_guest_steps
    WHERE session_hash IN (${sessionIn})
      AND (lease_token IS NULL OR lease_until<=?)
      AND (build_id<>? OR step_id<>?)
      AND (build_id,step_id) IN (
        SELECT build_id,step_id FROM finals_guest_steps
        WHERE session_hash IN (${sessionIn}) ORDER BY updated_at DESC,build_id DESC,step_id DESC OFFSET ?
      ) RETURNING result_key`)
    .bind(...sessionHashes, now, buildId, stepId, ...sessionHashes, maxPerSession);
}

function pruneResultKeys(results: { results: Record<string, unknown>[] }[]) {
  return results
    .flatMap(({ results }) => results)
    .flatMap(({ result_key }) => typeof result_key === "string" && result_key ? [result_key] : []);
}

async function prune(sessionHashes: string[], buildId: string, stepId: string, now: number) {
  const maxPerSession = guestStepsMaxPerSession();
  const [expired, extraBuild, extraSession] = await db().batch<{ result_key: string | null }>([
    pruneExpiredStatement(now),
    pruneBuildStatement(sessionHashes, buildId, stepId, now),
    pruneSessionStatement(sessionHashes, buildId, stepId, maxPerSession, now),
  ]);
  await deleteResults(pruneResultKeys([expired, extraBuild, extraSession]));
}

// Migrates a row hashed with the previous signing key to the primary key during rotation.
// The stored result_key path is intentionally left unchanged so existing R2 objects stay reachable.
function migrateStepStatement(
  sessionHashes: HashVariants,
  continuationHashes: HashVariants,
  buildId: string,
  stepId: string,
) {
  return db().prepare(`UPDATE finals_guest_steps
    SET session_hash=?, continuation_hash=?
    WHERE session_hash=? AND build_id=? AND step_id=? AND continuation_hash=?
      AND NOT EXISTS (
        SELECT 1 FROM finals_guest_steps existing
        WHERE existing.session_hash=? AND existing.build_id=? AND existing.step_id=?
      )
      AND NOT EXISTS (
        SELECT 1 FROM finals_guest_steps existing_cont
        WHERE existing_cont.session_hash=? AND existing_cont.build_id=? AND existing_cont.continuation_hash=?
      )`)
    .bind(
      sessionHashes.primary, continuationHashes.primary,
      sessionHashes.previous ?? "", buildId, stepId, continuationHashes.previous ?? "",
      sessionHashes.primary, buildId, stepId,
      sessionHashes.primary, buildId, continuationHashes.primary,
    );
}

// Rewrites continuation_hash for a row whose session_hash was already migrated (for example by
// completeGuestStep during rotation), keeping the row accessible after the previous key is removed.
function migrateContinuationStatement(
  sessionHashes: HashVariants,
  continuationHashes: HashVariants,
  buildId: string,
  stepId: string,
) {
  return db().prepare(`UPDATE finals_guest_steps
    SET continuation_hash=?
    WHERE session_hash=? AND build_id=? AND step_id=? AND continuation_hash=?
      AND NOT EXISTS (
        SELECT 1 FROM finals_guest_steps existing_cont
        WHERE existing_cont.session_hash=? AND existing_cont.build_id=? AND existing_cont.continuation_hash=?
      )`)
    .bind(
      continuationHashes.primary,
      sessionHashes.primary, buildId, stepId, continuationHashes.previous ?? "",
      sessionHashes.primary, buildId, continuationHashes.primary,
    );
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
  const sessionHashes = await digestVariants("guest-step-session", input.sessionId);
  const continuationHashes = await digestVariants("guest-step-continuation", input.continuation);
  const sessionHash = sessionHashes.primary;
  const continuationHash = continuationHashes.primary;
  const sessionIn = placeholders(sessionHashes.all.length);
  const continuationIn = placeholders(continuationHashes.all.length);

  // Fast path: serve active running leases and cached results without acquiring the
  // global advisory lock or running quota scans. Rows hashed under a previous signing
  // key fall through once so the batch migrates them to the primary hash.
  const precheck = await db().prepare(`SELECT session_hash,operation,continuation_hash,lease_token,lease_until,result_key,expires_at
    FROM finals_guest_steps WHERE session_hash IN (${sessionIn}) AND build_id=? AND step_id=?
    ORDER BY CASE WHEN session_hash=? THEN 0 ELSE 1 END LIMIT 1`)
    .bind(...sessionHashes.all, input.buildId, input.stepId, sessionHash)
    .first<{
      session_hash: string;
      operation: string;
      continuation_hash: string;
      lease_token: string | null;
      lease_until: number;
      result_key: string | null;
      expires_at: number;
    }>();
  if (precheck && precheck.expires_at > now) {
    const continuationMatches = precheck.continuation_hash === continuationHash ||
      (continuationHashes.previous !== null && precheck.continuation_hash === continuationHashes.previous);
    const needsMigration = precheck.session_hash !== sessionHash || precheck.continuation_hash !== continuationHash;
    if (precheck.operation === input.operation && continuationMatches && !needsMigration) {
      if (precheck.result_key) {
        const object = await bucket().get(precheck.result_key);
        return object ? { kind: "cached", body: await object.text() } : { kind: "conflict" };
      }
      if (precheck.lease_token && precheck.lease_until > now) {
        return {
          kind: "running",
          retryAfterMs: Math.max(250, precheck.lease_until - now),
          leaseOwner: leaseOwnerFromToken(precheck.lease_token, input.clientTabId),
        };
      }
    }
  }

  const maxPerSession = guestStepsMaxPerSession();
  const maxGlobalRows = guestStepsMaxGlobalRows();
  const maxGlobalBytes = guestStepsMaxGlobalBytes();
  const [, , , expired, extraBuild, , existing, continuationMatch, extraSession] = await db().batch([
    guestQuotaLock("quota:guest-steps"),
    migrateStepStatement(sessionHashes, continuationHashes, input.buildId, input.stepId),
    migrateContinuationStatement(sessionHashes, continuationHashes, input.buildId, input.stepId),
    pruneExpiredStatement(now),
    pruneBuildStatement(sessionHashes.all, input.buildId, input.stepId, now),
    db().prepare(`INSERT INTO finals_guest_steps
      (session_hash,build_id,step_id,operation,continuation_hash,lease_until,expires_at,updated_at)
      SELECT ?,?,?,?,?,0,?,?
      WHERE (SELECT COUNT(*) FROM finals_guest_steps WHERE expires_at>?)<?
        AND (SELECT COALESCE(SUM(COALESCE(result_bytes,0)),0) FROM finals_guest_steps WHERE expires_at>?)<?
        AND NOT EXISTS (
          SELECT 1 FROM finals_guest_steps
          WHERE session_hash IN (${sessionIn}) AND build_id=? AND step_id=?
        )
      ON CONFLICT DO NOTHING`)
      .bind(
        sessionHash, input.buildId, input.stepId, input.operation, continuationHash, now + stepTtlMs, now,
        now, maxGlobalRows,
        now, maxGlobalBytes,
        ...sessionHashes.all, input.buildId, input.stepId,
      ),
    db().prepare(`SELECT operation,continuation_hash,lease_token,lease_until,result_key
      FROM finals_guest_steps WHERE session_hash IN (${sessionIn}) AND build_id=? AND step_id=?
      ORDER BY CASE WHEN session_hash=? THEN 0 ELSE 1 END LIMIT 1`)
      .bind(...sessionHashes.all, input.buildId, input.stepId, sessionHash),
    db().prepare(`SELECT 1 AS found FROM finals_guest_steps
      WHERE session_hash IN (${sessionIn}) AND build_id=?
        AND continuation_hash IN (${continuationIn}) LIMIT 1`)
      .bind(...sessionHashes.all, input.buildId, ...continuationHashes.all),
    pruneSessionStatement(sessionHashes.all, input.buildId, input.stepId, maxPerSession, now),
  ]);
  await deleteResults(pruneResultKeys([expired, extraBuild, extraSession]));
  const row = existing.results[0] as {
    operation: string; continuation_hash: string; lease_token: string | null; lease_until: number; result_key: string | null;
  } | undefined;
  if (!row) {
    if (continuationMatch.results.length > 0) return { kind: "conflict" };
    throw new FinalsError("Guest AI exam storage is temporarily busy. Try again shortly or sign in.", 429);
  }
  const continuationMatches = row.continuation_hash === continuationHash ||
    (continuationHashes.previous !== null && row.continuation_hash === continuationHashes.previous);
  if (row.operation !== input.operation || !continuationMatches) return { kind: "conflict" };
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
    WHERE session_hash IN (${sessionIn}) AND build_id=? AND step_id=? AND result_key IS NULL
      AND (lease_token IS NULL OR lease_until<=?)`)
    .bind(leaseToken, now + stepLeaseMs, now, ...sessionHashes.all, input.buildId, input.stepId, now).run();
  if (Number(claimed.meta.changes ?? 0) !== 1) {
    const current = await db().prepare(`SELECT lease_token,lease_until FROM finals_guest_steps
      WHERE session_hash IN (${sessionIn}) AND build_id=? AND step_id=?
      ORDER BY CASE WHEN session_hash=? THEN 0 ELSE 1 END LIMIT 1`)
      .bind(...sessionHashes.all, input.buildId, input.stepId, sessionHash)
      .first<{ lease_token: string | null; lease_until: number }>();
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
  const sessionHashes = await digestVariants("guest-step-session", input.sessionId);
  const sessionIn = placeholders(sessionHashes.all.length);
  const now = Date.now();
  await bucket().put(input.resultKey, input.body, {
    httpMetadata: { contentType: "application/json" },
    customMetadata: { expiresAt: String(now + stepTtlMs) },
  });
  const [, , expired, result, current] = await db().batch([
    guestQuotaLock("quota:guest-steps"),
    db().prepare(`UPDATE finals_guest_steps SET session_hash=?
      WHERE session_hash=? AND build_id=? AND step_id=?
        AND NOT EXISTS (
          SELECT 1 FROM finals_guest_steps existing
          WHERE existing.session_hash=? AND existing.build_id=? AND existing.step_id=?
        )`)
      .bind(
        sessionHashes.primary,
        sessionHashes.previous ?? "", input.buildId, input.stepId,
        sessionHashes.primary, input.buildId, input.stepId,
      ),
    pruneExpiredStatement(now),
    db().prepare(`UPDATE finals_guest_steps
      SET result_key=?,result_bytes=?,lease_token=NULL,lease_until=0,updated_at=?
      WHERE session_hash IN (${sessionIn}) AND build_id=? AND step_id=? AND lease_token=? AND result_key IS NULL
        AND (SELECT COUNT(*) FROM finals_guest_steps WHERE expires_at>?)<=?
        AND (SELECT COALESCE(SUM(COALESCE(result_bytes,0)),0) FROM finals_guest_steps WHERE expires_at>?)+?<=?`)
      .bind(
        input.resultKey, bytes, now, ...sessionHashes.all, input.buildId, input.stepId, input.leaseToken,
        now, maxGlobalRows,
        now, bytes, maxGlobalBytes,
      ),
    db().prepare(`SELECT lease_token FROM finals_guest_steps
      WHERE session_hash IN (${sessionIn}) AND build_id=? AND step_id=?
      ORDER BY CASE WHEN session_hash=? THEN 0 ELSE 1 END LIMIT 1`)
      .bind(...sessionHashes.all, input.buildId, input.stepId, sessionHashes.primary),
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
  await prune(sessionHashes.all, input.buildId, input.stepId, Date.now());
  return true;
}

export async function releaseGuestStep(input: {
  sessionId: string; buildId: string; stepId: string; leaseToken: string;
}) {
  const sessionHashes = await digestVariants("guest-step-session", input.sessionId);
  const sessionIn = placeholders(sessionHashes.all.length);
  await db().prepare(`DELETE FROM finals_guest_steps
    WHERE session_hash IN (${sessionIn}) AND build_id=? AND step_id=? AND lease_token=? AND result_key IS NULL`)
    .bind(...sessionHashes.all, input.buildId, input.stepId, input.leaseToken).run();
}

export async function deleteGuestStepResults(sessionId: string, buildId: string) {
  const sessionHashes = await digestVariants("guest-step-session", sessionId);
  const sessionIn = placeholders(sessionHashes.all.length);
  const rows = await db().prepare(`SELECT result_key FROM finals_guest_steps
    WHERE session_hash IN (${sessionIn}) AND build_id=?`)
    .bind(...sessionHashes.all, buildId).all<{ result_key: string | null }>();
  await deleteResults(rows.results.flatMap(({ result_key }) => result_key ? [result_key] : []));
  await db().prepare(`DELETE FROM finals_guest_steps
    WHERE session_hash IN (${sessionIn}) AND build_id=?`)
    .bind(...sessionHashes.all, buildId).run();
}
