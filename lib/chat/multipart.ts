import { bucket, db, FinalsError } from "@/lib/finals/db";
import { indexTextAttachment, purgeExpiredUploads } from "@/lib/chat/files";
import {
  GUEST_UPLOAD_RESERVATION_TTL_MS,
  activeGuestAttachmentSql,
  guestQuotaLock,
  ownerMatcherForTier,
  quotaPolicyForTier,
  type ChatQuotaTier,
} from "./guest-limits";
import {
  UPLOAD_LEASE_MS,
  abortMultipartUploadIdempotent,
} from "../r2-multipart-abort";
export { UPLOAD_LEASE_MS };
const PART = 8 * 1024 * 1024;
type Upload = {
  id: string;
  thread_id: string;
  user_id: string;
  name: string;
  mime_type: string;
  size: number;
  object_key: string;
  status: string;
  created_at: number;
  upload_id: string;
  state: string;
  session_created_at: number;
  lease_at: number | null;
};
const display = (r: Upload) => ({
  id: r.id,
  name: r.name,
  mimeType: r.mime_type,
  size: r.size,
  status: r.status,
  createdAt: r.created_at,
});
async function session(thread: string, user: string, id: string) {
  const r = await db()
    .prepare(
      "SELECT a.*, s.upload_id, s.state, s.created_at AS session_created_at, s.lease_at FROM chat_attachments a JOIN chat_upload_sessions s ON s.attachment_id=a.id JOIN chat_threads t ON t.id=a.thread_id WHERE a.id=? AND a.thread_id=? AND a.user_id=? AND t.owner_id=? AND COALESCE(t.active_run_id,'')!='deleting'",
    )
    .bind(id, thread, user, user)
    .first<Upload>();
  if (!r) throw new FinalsError("Upload not found.", 404);
  return r;
}
function sessionExpiredMessage(tier: "guest" | "tutor-account") {
  return tier === "guest"
    ? "Guest upload session expired. Start a new upload."
    : "Tutor Chat upload session expired. Start a new upload.";
}
function quotaReachedMessage(tier: "guest" | "tutor-account") {
  return tier === "guest"
    ? "Guest file storage limit reached. Delete an existing file or sign in for more space."
    : "Tutor Chat file storage limit reached. Delete old threads or files to free space.";
}
function assertSessionFresh(
  r: Upload,
  tier: "guest" | "tutor-account",
  now = Date.now(),
) {
  if (Number(r.session_created_at) < now - GUEST_UPLOAD_RESERVATION_TTL_MS)
    throw new FinalsError(sessionExpiredMessage(tier), 410);
}
function attachmentCompletionQuotaSql(
  tier: "guest" | "tutor-account",
  user: string,
  excludeId: string,
  size: number,
  now = Date.now(),
): { sql: string; args: unknown[] } {
  const policy = quotaPolicyForTier(tier)!;
  const cutoff = now - GUEST_UPLOAD_RESERVATION_TTL_MS;
  const active = activeGuestAttachmentSql("a");
  const ownerMatch = ownerMatcherForTier(tier, user, "a.user_id");
  const args: unknown[] = [];
  const parts: string[] = [];
  const pushActive = () => args.push(cutoff, cutoff, cutoff);
  parts.push(
    `(SELECT COUNT(*) FROM chat_attachments a WHERE ${ownerMatch.sql} AND a.id!=? AND ${active}) < ?`,
  );
  args.push(ownerMatch.value, excludeId);
  pushActive();
  args.push(policy.maxFiles);
  parts.push(
    `(SELECT COALESCE(SUM(a.size),0) FROM chat_attachments a WHERE ${ownerMatch.sql} AND a.id!=? AND ${active}) + ? <= ?`,
  );
  args.push(ownerMatch.value, excludeId);
  pushActive();
  args.push(size, policy.maxOwnerBytes);
  if (policy.maxGlobalFiles !== null) {
    parts.push(
      `(SELECT COUNT(*) FROM chat_attachments a WHERE a.user_id LIKE ? AND a.id!=? AND ${active}) < ?`,
    );
    args.push(policy.globalOwnerLike, excludeId);
    pushActive();
    args.push(policy.maxGlobalFiles);
  }
  parts.push(
    `(SELECT COALESCE(SUM(a.size),0) FROM chat_attachments a WHERE a.user_id LIKE ? AND a.id!=? AND ${active}) + ? <= ?`,
  );
  args.push(policy.globalOwnerLike, excludeId);
  pushActive();
  args.push(size, policy.maxGlobalBytes);
  return { sql: parts.join(" AND "), args };
}
async function assertCompletionQuota(
  tier: "guest" | "tutor-account",
  id: string,
  user: string,
  size: number,
  now = Date.now(),
) {
  const quota = attachmentCompletionQuotaSql(tier, user, id, size, now);
  const [, result] = await db().batch([
    guestQuotaLock(),
    db()
      .prepare(
        `SELECT target.id FROM chat_attachments target
         WHERE target.id=? AND target.user_id=? AND target.status='uploading' AND ${quota.sql}`,
      )
      .bind(id, user, ...quota.args),
  ]);
  if (!result?.results?.length)
    throw new FinalsError(quotaReachedMessage(tier), 429);
}
async function transitionAttachmentStatus(
  tier: "guest" | "tutor-account",
  id: string,
  user: string,
  size: number,
  status: string,
  now = Date.now(),
) {
  const quota = attachmentCompletionQuotaSql(tier, user, id, size, now);
  const [, result] = await db().batch([
    guestQuotaLock(),
    db()
      .prepare(
        `UPDATE chat_attachments SET status=?
         WHERE id=? AND user_id=? AND status='uploading' AND ${quota.sql}`,
      )
      .bind(status, id, user, ...quota.args),
  ]);
  return Boolean(result?.meta.changes);
}

async function cleanupRejectedGuestCompletion(
  id: string,
  user: string,
  objectKey: string,
  uploadId: string,
  token: string,
) {
  const claimed = await db()
    .prepare(
      "UPDATE chat_upload_sessions SET state='deleting' WHERE attachment_id=? AND lease_token=? AND state='completing'",
    )
    .bind(id, token)
    .run();
  if (!claimed.meta.changes) return;
  const shards = await db()
    .prepare("SELECT object_key FROM chat_vector_shards WHERE attachment_id=?")
    .bind(id)
    .all<{ object_key: string }>();
  await db().batch([
    guestQuotaLock(),
    db()
      .prepare("DELETE FROM chat_vector_shards WHERE attachment_id=?")
      .bind(id),
    db().prepare("DELETE FROM chat_upload_parts WHERE attachment_id=?").bind(id),
    db()
      .prepare("DELETE FROM chat_attachment_chunks WHERE attachment_id=?")
      .bind(id),
    db()
      .prepare(
        `DELETE FROM chat_attachments
         WHERE id=? AND user_id=? AND status='uploading'
           AND EXISTS (SELECT 1 FROM chat_upload_sessions s WHERE s.attachment_id=chat_attachments.id AND s.lease_token=?)`,
      )
      .bind(id, user, token),
    db()
      .prepare(
        "DELETE FROM chat_upload_sessions WHERE attachment_id=? AND lease_token=?",
      )
      .bind(id, token),
  ]);
  for (const shard of shards.results)
    await bucket().delete(shard.object_key).catch(() => {});
  await bucket().delete(objectKey).catch(() => {});
  await abortMultipartUploadIfExists(objectKey, uploadId).catch(() => {});
}

export async function abortMultipartUploadIfExists(
  objectKey: string,
  uploadId: string,
) {
  await abortMultipartUploadIdempotent(bucket(), objectKey, uploadId);
}

export async function acquireUpload(
  id: string,
  state: string,
  maxAgeMs?: number,
  expiredMessage = "Upload session expired. Start a new upload.",
) {
  const token = crypto.randomUUID(),
    now = Date.now();
  const result =
    maxAgeMs !== undefined
      ? await db()
          .prepare(
            "UPDATE chat_upload_sessions SET state=?, lease_token=?, lease_at=? WHERE attachment_id=? AND created_at >= ? AND (state='open' OR (state IN ('part','completing','deleting') AND lease_at < ?))",
          )
          .bind(state, token, now, id, now - maxAgeMs, now - UPLOAD_LEASE_MS)
          .run()
      : await db()
          .prepare(
            "UPDATE chat_upload_sessions SET state=?, lease_token=?, lease_at=? WHERE attachment_id=? AND (state='open' OR (state IN ('part','completing','deleting') AND lease_at < ?))",
          )
          .bind(state, token, now, id, now - UPLOAD_LEASE_MS)
          .run();
  if (!result.meta.changes) {
    if (maxAgeMs !== undefined) {
      const current = await db()
        .prepare(
          "SELECT created_at FROM chat_upload_sessions WHERE attachment_id=?",
        )
        .bind(id)
        .first<{ created_at: number }>();
      if (current && Number(current.created_at) < now - maxAgeMs)
        throw new FinalsError(expiredMessage, 410);
    }
    throw new FinalsError("Another upload operation is in progress.", 409);
  }
  return token;
}
export async function releaseUpload(id: string, token: string, state = "open") {
  await db()
    .prepare(
      "UPDATE chat_upload_sessions SET state=?, lease_token=NULL, lease_at=NULL WHERE attachment_id=? AND lease_token=?",
    )
    .bind(state, id, token)
    .run();
}
async function parts(id: string) {
  return (
    await db()
      .prepare(
        "SELECT part_number AS partNumber, etag FROM chat_upload_parts WHERE attachment_id=? ORDER BY part_number",
      )
      .bind(id)
      .all<{ partNumber: number; etag: string }>()
  ).results;
}
export async function startMultipart(
  thread: string,
  user: string,
  input: {
    attachmentId?: string;
    name?: string;
    mimeType?: string;
    size?: number;
    duration?: number;
  },
  tier: ChatQuotaTier = "private-chat",
  beforeWrite?: () => Promise<void>,
) {
  const policy = quotaPolicyForTier(tier);
  if (input.attachmentId) {
    const r = await session(thread, user, input.attachmentId);
    if (policy && r.state !== "complete") assertSessionFresh(r, policy.tier);
    await beforeWrite?.();
    return { attachment: display(r), parts: await parts(r.id) };
  }
  const name = (typeof input.name === "string" ? input.name : "")
    .replace(/[\u0000-\u001f/\\]/g, "_")
    .slice(0, 200);
  const size = input.size,
    mime =
      typeof input.mimeType === "string"
        ? input.mimeType.split(";")[0].slice(0, 200)
        : "application/octet-stream";
  const maxFile = policy ? policy.maxFileBytes : 25 * 1024 * 1024;
  if (
    !/\.(pdf|pptx|docx|txt|md|csv|png|jpe?g|webp|gif|mp4|webm|mov)$/i.test(
      name,
    ) ||
    !Number.isSafeInteger(size) ||
    !size ||
    size < 1
  )
    throw new FinalsError("Choose a supported file within the size limit.");
  if (
    size > maxFile ||
    (/\.(png|jpe?g|webp|gif)$/i.test(name) && size > Math.min(PART, maxFile))
  )
    throw new FinalsError(
      tier === "guest"
        ? "Guest files must be 5 MiB or smaller."
        : tier === "tutor-account"
          ? `Tutor Chat files must be ${Math.max(1, Math.floor(maxFile / (1024 * 1024)))} MiB or smaller.`
          : "Choose a supported file within the size limit.",
      policy ? 413 : 400,
    );
  if (
    /\.(mp4|mov|webm)$/i.test(name) &&
    (!Number.isFinite(input.duration) ||
      !input.duration ||
      input.duration <= 0 ||
      input.duration > 600)
  )
    throw new FinalsError("Video duration must be between 0 and 600 seconds.");
  await beforeWrite?.();
  if (policy) await purgeExpiredUploads(policy.globalOwnerLike).catch(() => {});
  const id = crypto.randomUUID(),
    prefix = policy ? policy.r2Prefix : "private-chat",
    key = `${prefix}/${crypto.randomUUID()}/${id}`,
    now = Date.now();
  const cutoff = now - GUEST_UPLOAD_RESERVATION_TTL_MS;
  const active = activeGuestAttachmentSql("a");
  let result;
  if (policy) {
    const ownerMatch = ownerMatcherForTier(policy.tier, user, "a.user_id");
    const globalFileClause =
      policy.maxGlobalFiles !== null
        ? ` AND (SELECT COUNT(*) FROM chat_attachments a WHERE a.user_id LIKE ? AND ${active})<?`
        : "";
    const globalFileArgs =
      policy.maxGlobalFiles !== null
        ? [policy.globalOwnerLike, cutoff, cutoff, cutoff, policy.maxGlobalFiles]
        : [];
    result = (
      await db().batch([
        guestQuotaLock(),
        db()
          .prepare(
            `INSERT INTO chat_attachments (id,thread_id,user_id,name,mime_type,size,object_key,status,created_at)
             SELECT ?,?,?,?,?,?,?,'uploading',?
             WHERE EXISTS (SELECT 1 FROM chat_threads WHERE id=? AND owner_id=? AND COALESCE(active_run_id,'')!='deleting')
               AND (SELECT COUNT(*) FROM chat_attachments a WHERE ${ownerMatch.sql} AND ${active})<?
               AND (SELECT COALESCE(SUM(a.size),0) FROM chat_attachments a WHERE ${ownerMatch.sql} AND ${active})+?<=?${globalFileClause}
               AND (SELECT COALESCE(SUM(a.size),0) FROM chat_attachments a WHERE a.user_id LIKE ? AND ${active})+?<=?`,
          )
          .bind(
            id,
            thread,
            user,
            name,
            mime,
            size,
            key,
            now,
            thread,
            user,
            ownerMatch.value,
            cutoff,
            cutoff,
            cutoff,
            policy.maxFiles,
            ownerMatch.value,
            cutoff,
            cutoff,
            cutoff,
            size,
            policy.maxOwnerBytes,
            ...globalFileArgs,
            policy.globalOwnerLike,
            cutoff,
            cutoff,
            cutoff,
            size,
            policy.maxGlobalBytes,
          ),
      ])
    )[1];
  } else {
    result = await db()
      .prepare(
        "INSERT INTO chat_attachments (id,thread_id,user_id,name,mime_type,size,object_key,status,created_at) SELECT ?,?,?,?,?,?,?,'uploading',? WHERE EXISTS (SELECT 1 FROM chat_threads WHERE id=? AND owner_id=? AND COALESCE(active_run_id,'')!='deleting') AND (SELECT COUNT(*) FROM chat_attachments WHERE thread_id=? AND user_id=?)<50",
      )
      .bind(
        id,
        thread,
        user,
        name,
        mime,
        size,
        key,
        now,
        thread,
        user,
        thread,
        user,
      )
      .run();
  }
  if (!result?.meta.changes)
    throw new FinalsError(
      tier === "guest"
        ? "Guest file storage limit reached. Delete an existing file or sign in for more space."
        : tier === "tutor-account"
          ? "Tutor Chat file storage limit reached. Delete old threads or files to free space."
          : "Chat unavailable or file limit reached.",
      policy ? 429 : 400,
    );
  let upload: R2MultipartUpload | undefined;
  try {
    upload = await bucket().createMultipartUpload(key, {
      httpMetadata: { contentType: mime },
    });
    await db()
      .prepare(
        "INSERT INTO chat_upload_sessions (attachment_id,upload_id,created_at) VALUES (?,?,?)",
      )
      .bind(id, upload.uploadId, now)
      .run();
    return {
      attachment: {
        id,
        name,
        mimeType: mime,
        size,
        status: "uploading",
        createdAt: now,
      },
      parts: [],
    };
  } catch (error) {
    if (upload) await upload.abort();
    await db()
      .prepare("DELETE FROM chat_attachments WHERE id=? AND user_id=?")
      .bind(id, user)
      .run();
    throw error;
  }
}
export async function uploadPart(
  request: Request,
  thread: string,
  user: string,
  id: string,
  number: number,
  tier: ChatQuotaTier = "private-chat",
  beforeWrite?: () => Promise<void>,
) {
  const r = await session(thread, user, id);
  const policy = quotaPolicyForTier(tier);
  if (policy) assertSessionFresh(r, policy.tier);
  const count = Math.ceil(r.size / PART),
    expected = number === count ? r.size - PART * (count - 1) : PART;
  if (
    !Number.isSafeInteger(number) ||
    number < 1 ||
    number > count ||
    Number(request.headers.get("content-length")) !== expected ||
    !request.body
  )
    throw new FinalsError("Invalid upload part.");
  await beforeWrite?.();
  const token = await acquireUpload(
    id,
    "part",
    policy ? GUEST_UPLOAD_RESERVATION_TTL_MS : undefined,
    policy ? sessionExpiredMessage(policy.tier) : undefined,
  );
  try {
    const fixed = new FixedLengthStream(expected);
    const upload = bucket().resumeMultipartUpload(r.object_key, r.upload_id);
    const [part] = await Promise.all([
      upload.uploadPart(number, fixed.readable),
      request.body.pipeTo(fixed.writable),
    ]);
    await db()
      .prepare(
        "INSERT INTO chat_upload_parts (attachment_id,part_number,etag) VALUES (?,?,?) ON CONFLICT (attachment_id,part_number) DO UPDATE SET etag=excluded.etag",
      )
      .bind(id, number, part.etag)
      .run();
    return part;
  } finally {
    await releaseUpload(id, token);
  }
}
export async function completeMultipart(
  thread: string,
  user: string,
  id: string,
  tier: ChatQuotaTier = "private-chat",
  beforeWrite?: () => Promise<void>,
) {
  const r = await session(thread, user, id);
  if (r.state === "complete") return display(r);
  const policy = quotaPolicyForTier(tier);
  if (policy) assertSessionFresh(r, policy.tier);
  await beforeWrite?.();
  const token = await acquireUpload(
    id,
    "completing",
    policy ? GUEST_UPLOAD_RESERVATION_TTL_MS : undefined,
    policy ? sessionExpiredMessage(policy.tier) : undefined,
  );
  try {
    const ps = await parts(id),
      count = Math.ceil(r.size / PART);
    if (ps.length !== count || ps.some((p, i) => p.partNumber !== i + 1))
      throw new FinalsError("Upload is missing parts.", 409);
    const existing = await bucket().head(r.object_key);
    if (existing && existing.size !== r.size)
      throw new FinalsError("Stored file size does not match upload.", 409);
    if (policy) {
      try {
        await assertCompletionQuota(policy.tier, id, user, r.size);
      } catch (error) {
        if (
          policy.tier === "guest" &&
          error instanceof FinalsError &&
          error.status === 429
        ) {
          await cleanupRejectedGuestCompletion(
            id,
            user,
            r.object_key,
            r.upload_id,
            token,
          );
        }
        throw error;
      }
    }
    if (!existing)
      await bucket()
        .resumeMultipartUpload(r.object_key, r.upload_id)
        .complete(ps);
    const status = await indexTextAttachment(
      id,
      r.object_key,
      r.name,
      policy
        ? { owner: user, tier: policy.tier, skipStatusUpdate: true }
        : undefined,
    );
    if (policy) {
      const transitioned = await transitionAttachmentStatus(
        policy.tier,
        id,
        user,
        r.size,
        status,
      );
      if (!transitioned) {
        if (policy.tier === "guest") {
          await cleanupRejectedGuestCompletion(
            id,
            user,
            r.object_key,
            r.upload_id,
            token,
          );
        } else {
          await bucket().delete(r.object_key).catch(() => {});
          if (status === "ready")
            await db()
              .prepare("DELETE FROM chat_attachment_chunks WHERE attachment_id=?")
              .bind(id)
              .run()
              .catch(() => {});
        }
        throw new FinalsError(quotaReachedMessage(policy.tier), 429);
      }
    }
    await releaseUpload(id, token, "complete");
    return display({ ...r, status });
  } catch (error) {
    await releaseUpload(id, token);
    throw error;
  }
}
