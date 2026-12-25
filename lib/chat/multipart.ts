import { bucket, db, FinalsError } from "@/lib/finals/db";
import { indexTextAttachment, purgeExpiredGuestUploads } from "@/lib/chat/files";
import {
  GUEST_MAX_CHUNKS,
  GUEST_MAX_FILE_BYTES,
  GUEST_MAX_FILES,
  GUEST_MAX_OWNER_BYTES,
  GUEST_OWNER_LIKE,
  GUEST_UPLOAD_RESERVATION_TTL_MS,
  activeGuestAttachmentSql,
  guestMaxGlobalBytes,
  guestQuotaLock,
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
function assertGuestSessionFresh(r: Upload, now = Date.now()) {
  if (Number(r.session_created_at) < now - GUEST_UPLOAD_RESERVATION_TTL_MS) {
    throw new FinalsError(
      "Guest upload session expired. Start a new upload.",
      410,
    );
  }
}
async function assertGuestCompletionQuota(
  id: string,
  user: string,
  size: number,
  now = Date.now(),
) {
  const cutoff = now - GUEST_UPLOAD_RESERVATION_TTL_MS;
  const active = activeGuestAttachmentSql("a");
  const [, result] = await db().batch([
    guestQuotaLock(),
    db()
      .prepare(
        `SELECT target.id
         FROM chat_attachments target
         WHERE target.id=? AND target.user_id=? AND target.status='uploading'
           AND (SELECT COUNT(*) FROM chat_attachments a WHERE a.user_id=? AND a.id!=? AND ${active})<?
           AND (SELECT COALESCE(SUM(a.size),0) FROM chat_attachments a WHERE a.user_id=? AND a.id!=? AND ${active})+?<=?
           AND (SELECT COALESCE(SUM(a.size),0) FROM chat_attachments a WHERE a.user_id LIKE ? AND a.id!=? AND ${active})+?<=?`,
      )
      .bind(
        id,
        user,
        user,
        id,
        cutoff,
        cutoff,
        cutoff,
        GUEST_MAX_FILES,
        user,
        id,
        cutoff,
        cutoff,
        cutoff,
        size,
        GUEST_MAX_OWNER_BYTES,
        GUEST_OWNER_LIKE,
        id,
        cutoff,
        cutoff,
        cutoff,
        size,
        guestMaxGlobalBytes(),
      ),
  ]);
  if (!result?.results?.length) {
    throw new FinalsError(
      "Guest file storage limit reached. Delete an existing file or sign in for more space.",
      429,
    );
  }
}
async function transitionGuestAttachmentStatus(
  id: string,
  user: string,
  size: number,
  status: string,
  now = Date.now(),
) {
  const cutoff = now - GUEST_UPLOAD_RESERVATION_TTL_MS;
  const active = activeGuestAttachmentSql("a");
  const [, result] = await db().batch([
    guestQuotaLock(),
    db()
      .prepare(
        `UPDATE chat_attachments
         SET status=?
         WHERE id=? AND user_id=? AND status='uploading'
           AND (SELECT COUNT(*) FROM chat_attachments a WHERE a.user_id=? AND a.id!=? AND ${active})<?
           AND (SELECT COALESCE(SUM(a.size),0) FROM chat_attachments a WHERE a.user_id=? AND a.id!=? AND ${active})+?<=?
           AND (SELECT COALESCE(SUM(a.size),0) FROM chat_attachments a WHERE a.user_id LIKE ? AND a.id!=? AND ${active})+?<=?`,
      )
      .bind(
        status,
        id,
        user,
        user,
        id,
        cutoff,
        cutoff,
        cutoff,
        GUEST_MAX_FILES,
        user,
        id,
        cutoff,
        cutoff,
        cutoff,
        size,
        GUEST_MAX_OWNER_BYTES,
        GUEST_OWNER_LIKE,
        id,
        cutoff,
        cutoff,
        cutoff,
        size,
        guestMaxGlobalBytes(),
      ),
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
        throw new FinalsError(
          "Guest upload session expired. Start a new upload.",
          410,
        );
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
  guest = false,
  beforeWrite?: () => Promise<void>,
) {
  if (input.attachmentId) {
    const r = await session(thread, user, input.attachmentId);
    if (guest && r.state !== "complete") assertGuestSessionFresh(r);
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
  const maxFile = guest ? GUEST_MAX_FILE_BYTES : 25 * 1024 * 1024;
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
      guest
        ? "Guest files must be 5 MiB or smaller."
        : "Choose a supported file within the size limit.",
      guest ? 413 : 400,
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
  if (guest) await purgeExpiredGuestUploads().catch(() => {});
  const id = crypto.randomUUID(),
    key = `${guest ? "guest-chat" : "private-chat"}/${crypto.randomUUID()}/${id}`,
    now = Date.now();
  const cutoff = now - GUEST_UPLOAD_RESERVATION_TTL_MS;
  const active = activeGuestAttachmentSql("a");
  const result = guest
    ? (
        await db().batch([
          guestQuotaLock(),
          db()
            .prepare(
              `INSERT INTO chat_attachments (id,thread_id,user_id,name,mime_type,size,object_key,status,created_at)
               SELECT ?,?,?,?,?,?,?,'uploading',?
               WHERE EXISTS (SELECT 1 FROM chat_threads WHERE id=? AND owner_id=? AND COALESCE(active_run_id,'')!='deleting')
                 AND (SELECT COUNT(*) FROM chat_attachments a WHERE a.user_id=? AND ${active})<?
                 AND (SELECT COALESCE(SUM(a.size),0) FROM chat_attachments a WHERE a.user_id=? AND ${active})+?<=?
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
              user,
              cutoff,
              cutoff,
              cutoff,
              GUEST_MAX_FILES,
              user,
              cutoff,
              cutoff,
              cutoff,
              size,
              GUEST_MAX_OWNER_BYTES,
              GUEST_OWNER_LIKE,
              cutoff,
              cutoff,
              cutoff,
              size,
              guestMaxGlobalBytes(),
            ),
        ])
      )[1]
    : await db()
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
  if (!result?.meta.changes)
    throw new FinalsError(
      guest
        ? "Guest file storage limit reached. Delete an existing file or sign in for more space."
        : "Chat unavailable or file limit reached.",
      guest ? 429 : 400,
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
  guest = false,
  beforeWrite?: () => Promise<void>,
) {
  const r = await session(thread, user, id);
  if (guest) assertGuestSessionFresh(r);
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
    guest ? GUEST_UPLOAD_RESERVATION_TTL_MS : undefined,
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
  guest = false,
  beforeWrite?: () => Promise<void>,
) {
  const r = await session(thread, user, id);
  if (r.state === "complete") return display(r);
  if (guest) assertGuestSessionFresh(r);
  await beforeWrite?.();
  const token = await acquireUpload(
    id,
    "completing",
    guest ? GUEST_UPLOAD_RESERVATION_TTL_MS : undefined,
  );
  try {
    const ps = await parts(id),
      count = Math.ceil(r.size / PART);
    if (ps.length !== count || ps.some((p, i) => p.partNumber !== i + 1))
      throw new FinalsError("Upload is missing parts.", 409);
    const existing = await bucket().head(r.object_key);
    if (existing && existing.size !== r.size)
      throw new FinalsError("Stored file size does not match upload.", 409);
    if (guest) {
      try {
        await assertGuestCompletionQuota(id, user, r.size);
      } catch (error) {
        if (error instanceof FinalsError && error.status === 429) {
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
      guest
        ? { owner: user, maxChunks: GUEST_MAX_CHUNKS, skipStatusUpdate: true }
        : undefined,
    );
    if (guest) {
      const transitioned = await transitionGuestAttachmentStatus(
        id,
        user,
        r.size,
        status,
      );
      if (!transitioned) {
        await cleanupRejectedGuestCompletion(
          id,
          user,
          r.object_key,
          r.upload_id,
          token,
        );
        throw new FinalsError(
          "Guest file storage limit reached. Delete an existing file or sign in for more space.",
          429,
        );
      }
    }
    await releaseUpload(id, token, "complete");
    return display({
      ...r,
      status,
    });
  } catch (error) {
    await releaseUpload(id, token);
    throw error;
  }
}
