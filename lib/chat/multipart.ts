import { bucket, db, FinalsError } from "@/lib/finals/db";
import { indexTextAttachment, purgeExpiredGuestUploads } from "@/lib/chat/files";
import {
  GUEST_GLOBAL_USAGE_OWNER,
  GUEST_MAX_CHUNKS,
  GUEST_MAX_FILE_BYTES,
  GUEST_OWNER_LIKE,
  GUEST_UPLOAD_RESERVATION_TTL_MS,
  clampNonNegativeExpr,
  guestAttachmentQuotaSql,
  guestMaxGlobalBytes,
  guestUsageLockStatements,
  isGuestQuotaAbortError,
  staleGuestUploadWhereSql,
} from "./guest-limits";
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
      "SELECT a.*, s.upload_id, s.state FROM chat_attachments a JOIN chat_upload_sessions s ON s.attachment_id=a.id JOIN chat_threads t ON t.id=a.thread_id WHERE a.id=? AND a.thread_id=? AND a.user_id=? AND t.owner_id=? AND COALESCE(t.active_run_id,'')!='deleting'",
    )
    .bind(id, thread, user, user)
    .first<Upload>();
  if (!r) throw new FinalsError("Upload not found.", 404);
  return r;
}
export const UPLOAD_LEASE_MS = 60 * 60 * 1000;

function isMissingMultipartUploadError(error: unknown): boolean {
  if (typeof error === "string") {
    return /\b(NoSuchUpload|10024|404)\b|not\s*found|does not exist|no such upload/i.test(
      error,
    );
  }
  if (!error || typeof error !== "object") return false;
  const err = error as {
    name?: unknown;
    code?: unknown;
    status?: unknown;
    statusCode?: unknown;
    message?: unknown;
    cause?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  if (
    err.name === "NoSuchUpload" ||
    err.code === "NoSuchUpload" ||
    err.code === 10024 ||
    err.code === "10024" ||
    err.status === 404 ||
    err.statusCode === 404 ||
    err.$metadata?.httpStatusCode === 404
  ) {
    return true;
  }
  if (
    typeof err.message === "string" &&
    /\b(NoSuchUpload|10024|404)\b|not\s*found|does not exist|no such upload/i.test(
      err.message,
    )
  ) {
    return true;
  }
  if (err.cause && err.cause !== error) {
    return isMissingMultipartUploadError(err.cause);
  }
  return false;
}

export async function abortMultipartUploadIfExists(
  objectKey: string,
  uploadId: string,
) {
  try {
    await bucket().resumeMultipartUpload(objectKey, uploadId).abort();
  } catch (error) {
    if (isMissingMultipartUploadError(error)) return;
    throw error;
  }
}

export async function acquireUpload(id: string, state: string) {
  const token = crypto.randomUUID(),
    now = Date.now();
  const result = await db()
    .prepare(
      "UPDATE chat_upload_sessions SET state=?, lease_token=?, lease_at=? WHERE attachment_id=? AND (state='open' OR (state IN ('part','completing','deleting') AND lease_at < ?))",
    )
    .bind(state, token, now, id, now - UPLOAD_LEASE_MS)
    .run();
  if (!result.meta.changes)
    throw new FinalsError("Another upload operation is in progress.", 409);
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
  const stale = staleGuestUploadWhereSql("a");
  let result;
  if (guest) {
    const quota = guestAttachmentQuotaSql(user, size, cutoff);
    const globalMax = guestMaxGlobalBytes();
    try {
      result = (
        await db().batch([
          ...guestUsageLockStatements(user, now),
          db()
            .prepare(
              `INSERT INTO chat_attachments (id,thread_id,user_id,name,mime_type,size,object_key,status,created_at)
               SELECT ?,?,?,?,?,?,?,'uploading',?
               WHERE EXISTS (SELECT 1 FROM chat_threads WHERE id=? AND owner_id=? AND COALESCE(active_run_id,'')!='deleting')
                 AND ${quota.sql}`,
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
              ...quota.args,
            ),
          db()
            .prepare(
              `UPDATE chat_guest_usage SET attachment_files=attachment_files+1,attachment_bytes=attachment_bytes+?,updated_at=?
               WHERE owner_id=? AND EXISTS (SELECT 1 FROM chat_attachments WHERE id=?)`,
            )
            .bind(size, now, user, id),
          db()
            .prepare(
              `UPDATE chat_guest_usage SET attachment_files=attachment_files+1,attachment_bytes=attachment_bytes+?,updated_at=?
               WHERE owner_id=? AND EXISTS (SELECT 1 FROM chat_attachments WHERE id=?)
               RETURNING 1 / CASE WHEN attachment_bytes - (SELECT COALESCE(SUM(a.size),0) FROM chat_attachments a WHERE a.user_id LIKE ? AND ${stale}) > ? THEN 0 ELSE 1 END AS ok`,
            )
            .bind(
              size,
              now,
              GUEST_GLOBAL_USAGE_OWNER,
              id,
              GUEST_OWNER_LIKE,
              cutoff,
              cutoff,
              cutoff,
              globalMax,
            ),
        ])
      )[3];
    } catch (error) {
      if (isGuestQuotaAbortError(error))
        throw new FinalsError(
          "Guest file storage limit reached. Delete an existing file or sign in for more space.",
          429,
        );
      throw error;
    }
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
    if (guest) {
      const rollbackNow = Date.now();
      await db().batch([
        ...guestUsageLockStatements(user, rollbackNow),
        db()
          .prepare(
            `UPDATE chat_guest_usage
             SET attachment_files=${clampNonNegativeExpr("attachment_files", "-1")},
                 attachment_bytes=${clampNonNegativeExpr("attachment_bytes", "-?")},
                 updated_at=?
             WHERE owner_id=? AND EXISTS (SELECT 1 FROM chat_attachments WHERE id=? AND user_id=?)`,
          )
          .bind(size, size, rollbackNow, user, id, user),
        db()
          .prepare(
            `UPDATE chat_guest_usage
             SET attachment_files=${clampNonNegativeExpr("attachment_files", "-1")},
                 attachment_bytes=${clampNonNegativeExpr("attachment_bytes", "-?")},
                 updated_at=?
             WHERE owner_id=? AND EXISTS (SELECT 1 FROM chat_attachments WHERE id=? AND user_id=?)`,
          )
          .bind(size, size, rollbackNow, GUEST_GLOBAL_USAGE_OWNER, id, user),
        db()
          .prepare("DELETE FROM chat_attachments WHERE id=? AND user_id=?")
          .bind(id, user),
      ]);
    } else {
      await db()
        .prepare("DELETE FROM chat_attachments WHERE id=? AND user_id=?")
        .bind(id, user)
        .run();
    }
    throw error;
  }
}
export async function uploadPart(
  request: Request,
  thread: string,
  user: string,
  id: string,
  number: number,
  beforeWrite?: () => Promise<void>,
) {
  const r = await session(thread, user, id);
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
  const token = await acquireUpload(id, "part");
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
  await beforeWrite?.();
  const token = await acquireUpload(id, "completing");
  try {
    const ps = await parts(id),
      count = Math.ceil(r.size / PART);
    if (ps.length !== count || ps.some((p, i) => p.partNumber !== i + 1))
      throw new FinalsError("Upload is missing parts.", 409);
    const existing = await bucket().head(r.object_key);
    if (existing && existing.size !== r.size)
      throw new FinalsError("Stored file size does not match upload.", 409);
    if (!existing)
      await bucket()
        .resumeMultipartUpload(r.object_key, r.upload_id)
        .complete(ps);
    await indexTextAttachment(
      id,
      r.object_key,
      r.name,
      guest ? { owner: user, maxChunks: GUEST_MAX_CHUNKS } : undefined,
    );
    await releaseUpload(id, token, "complete");
    return display({
      ...r,
      status: /\.(txt|md|csv)$/i.test(r.name) ? "ready" : "uploaded",
    });
  } catch (error) {
    await releaseUpload(id, token);
    throw error;
  }
}
