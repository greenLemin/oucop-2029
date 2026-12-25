import { bucket, db, FinalsError } from "@/lib/finals/db";
import {
  GUEST_GLOBAL_USAGE_OWNER,
  GUEST_MAX_CHUNK_CHARS,
  GUEST_MAX_CHUNKS,
  GUEST_MAX_EXTRACT_OFFSET,
  GUEST_MAX_EXTRACT_PAGES,
  GUEST_MAX_FILE_BYTES,
  GUEST_OWNER_LIKE,
  GUEST_UPLOAD_RESERVATION_TTL_MS,
  charLength,
  clampNonNegativeExpr,
  guestAttachmentQuotaSql,
  guestMaxGlobalBytes,
  guestMaxGlobalChunkChars,
  guestMaxGlobalChunks,
  guestUsageLockStatements,
  isGuestOwner,
  isGuestQuotaAbortError,
  staleGuestUploadWhereSql,
} from "./guest-limits";
import {
  abortMultipartUploadIfExists,
  UPLOAD_LEASE_MS,
} from "@/lib/chat/multipart";

const MAX_FILE = 25 * 1024 * 1024;
const MAX_FILES = 50;
type Row = {
  id: string;
  name: string;
  mime_type: string;
  size: number;
  object_key: string;
  status: string;
  created_at: number;
};

async function owned(thread: string, user: string) {
  const row = await db()
    .prepare("SELECT id FROM chat_threads WHERE id = ? AND owner_id = ?")
    .bind(thread, user)
    .first();
  if (!row) throw new FinalsError("Chat not found.", 404);
}
function present(row: Row) {
  return {
    id: row.id,
    name: row.name,
    mimeType: row.mime_type,
    size: row.size,
    status: row.status,
    createdAt: row.created_at,
  };
}

type StaleUpload = {
  id: string;
  thread_id: string;
  user_id: string;
  size: number;
  object_key: string;
  upload_id: string | null;
  state: string | null;
};

export async function purgeExpiredGuestUploads(
  now = Date.now(),
  limit = 5,
) {
  const cutoff = now - GUEST_UPLOAD_RESERVATION_TTL_MS;
  const { results } = await db()
    .prepare(
      `SELECT a.id,a.thread_id,a.user_id,a.size,a.object_key,s.upload_id,s.state
       FROM chat_attachments a
       LEFT JOIN chat_upload_sessions s ON s.attachment_id=a.id
       WHERE a.user_id LIKE ? AND a.status='uploading' AND (
         (s.attachment_id IS NULL AND a.created_at < ?)
         OR (s.state='open' AND s.created_at < ?)
         OR (s.state IN ('part','completing','deleting') AND (s.lease_at IS NULL OR s.lease_at < ?))
       )
       ORDER BY a.created_at LIMIT ?`,
    )
    .bind(GUEST_OWNER_LIKE, cutoff, cutoff, cutoff, limit)
    .all<StaleUpload>();
  let removed = 0;
  for (const row of results) {
    let claimedToken: string | undefined;
    try {
      if (row.state === null) {
        const shards = await db()
          .prepare("SELECT object_key FROM chat_vector_shards WHERE attachment_id=?")
          .bind(row.id)
          .all<{ object_key: string }>();
        const chunkCountSql =
          "(SELECT COUNT(*) FROM chat_attachment_chunks WHERE attachment_id=?)";
        const chunkCharsSql =
          "(SELECT COALESCE(SUM(length(content)),0) FROM chat_attachment_chunks WHERE attachment_id=?)";
        const guard =
          "EXISTS (SELECT 1 FROM chat_attachments a WHERE a.id=? AND a.user_id=? AND a.status='uploading' AND a.created_at<? AND NOT EXISTS (SELECT 1 FROM chat_upload_sessions s WHERE s.attachment_id=a.id))";
        const decrementSql =
          `UPDATE chat_guest_usage SET ` +
          `attachment_files=${clampNonNegativeExpr("attachment_files", "-1")},` +
          `attachment_bytes=${clampNonNegativeExpr("attachment_bytes", "-?")},` +
          `attachment_chunks=${clampNonNegativeExpr("attachment_chunks", `-${chunkCountSql}`)},` +
          `attachment_chunk_chars=${clampNonNegativeExpr("attachment_chunk_chars", `-${chunkCharsSql}`)},` +
          `updated_at=? WHERE owner_id=? AND ${guard}`;
        const batchResults = await db().batch([
          ...guestUsageLockStatements(row.user_id, now),
          db()
            .prepare(decrementSql)
            .bind(
              row.size,
              row.size,
              row.id,
              row.id,
              row.id,
              row.id,
              now,
              row.user_id,
              row.id,
              row.user_id,
              cutoff,
            ),
          db()
            .prepare(decrementSql)
            .bind(
              row.size,
              row.size,
              row.id,
              row.id,
              row.id,
              row.id,
              now,
              GUEST_GLOBAL_USAGE_OWNER,
              row.id,
              row.user_id,
              cutoff,
            ),
          db()
            .prepare(
              `DELETE FROM chat_vector_shards WHERE attachment_id=? AND ${guard}`,
            )
            .bind(row.id, row.id, row.user_id, cutoff),
          db()
            .prepare(
              `DELETE FROM chat_attachment_chunks WHERE attachment_id=? AND ${guard}`,
            )
            .bind(row.id, row.id, row.user_id, cutoff),
          db()
            .prepare(
              `DELETE FROM chat_attachments
               WHERE id=? AND user_id=? AND status='uploading' AND created_at<?
                 AND NOT EXISTS (SELECT 1 FROM chat_upload_sessions s WHERE s.attachment_id=chat_attachments.id)`,
            )
            .bind(row.id, row.user_id, cutoff),
        ]);
        if (!batchResults[7]?.meta.changes) continue;
        for (const shard of shards.results)
          await bucket().delete(shard.object_key).catch(() => {});
        await bucket().delete(row.object_key).catch(() => {});
        removed++;
        continue;
      }
      claimedToken = crypto.randomUUID();
      const claim = await db()
        .prepare(
          `UPDATE chat_upload_sessions SET state='deleting', lease_token=?, lease_at=?
           WHERE attachment_id=? AND (
             (state='open' AND created_at < ?)
             OR (state IN ('part','completing','deleting') AND (lease_at IS NULL OR lease_at < ?))
           )`,
        )
        .bind(claimedToken, now, row.id, cutoff, cutoff)
        .run();
      if (!claim.meta.changes) {
        claimedToken = undefined;
        continue;
      }
      if (
        row.state !== "complete" &&
        row.upload_id &&
        !(await bucket().head(row.object_key))
      )
        await abortMultipartUploadIfExists(row.object_key, row.upload_id);
      const shards = await db()
        .prepare("SELECT object_key FROM chat_vector_shards WHERE attachment_id=?")
        .bind(row.id)
        .all<{ object_key: string }>();
      for (const shard of shards.results)
        await bucket().delete(shard.object_key).catch(() => {});
      await bucket().delete(row.object_key).catch(() => {});
      const chunkCountSql =
        "(SELECT COUNT(*) FROM chat_attachment_chunks WHERE attachment_id=?)";
      const chunkCharsSql =
        "(SELECT COALESCE(SUM(length(content)),0) FROM chat_attachment_chunks WHERE attachment_id=?)";
      const guard =
        "EXISTS (SELECT 1 FROM chat_attachments a JOIN chat_upload_sessions s ON s.attachment_id=a.id WHERE a.id=? AND a.user_id=? AND a.status='uploading' AND s.lease_token=?)";
      const decrementSql =
        `UPDATE chat_guest_usage SET ` +
        `attachment_files=${clampNonNegativeExpr("attachment_files", "-1")},` +
        `attachment_bytes=${clampNonNegativeExpr("attachment_bytes", "-?")},` +
        `attachment_chunks=${clampNonNegativeExpr("attachment_chunks", `-${chunkCountSql}`)},` +
        `attachment_chunk_chars=${clampNonNegativeExpr("attachment_chunk_chars", `-${chunkCharsSql}`)},` +
        `updated_at=? WHERE owner_id=? AND ${guard}`;
      await db().batch([
        ...guestUsageLockStatements(row.user_id, now),
        db()
          .prepare(decrementSql)
          .bind(
            row.size,
            row.size,
            row.id,
            row.id,
            row.id,
            row.id,
            now,
            row.user_id,
            row.id,
            row.user_id,
            claimedToken,
          ),
        db()
          .prepare(decrementSql)
          .bind(
            row.size,
            row.size,
            row.id,
            row.id,
            row.id,
            row.id,
            now,
            GUEST_GLOBAL_USAGE_OWNER,
            row.id,
            row.user_id,
            claimedToken,
          ),
        db()
          .prepare("DELETE FROM chat_vector_shards WHERE attachment_id=?")
          .bind(row.id),
        db()
          .prepare("DELETE FROM chat_upload_parts WHERE attachment_id=?")
          .bind(row.id),
        db()
          .prepare("DELETE FROM chat_attachment_chunks WHERE attachment_id=?")
          .bind(row.id),
        db()
          .prepare(
            `DELETE FROM chat_attachments WHERE id=? AND user_id=? AND status='uploading'
             AND EXISTS (SELECT 1 FROM chat_upload_sessions s WHERE s.attachment_id=chat_attachments.id AND s.lease_token=?)`,
          )
          .bind(row.id, row.user_id, claimedToken),
        db()
          .prepare(
            "DELETE FROM chat_upload_sessions WHERE attachment_id=? AND lease_token=?",
          )
          .bind(row.id, claimedToken),
      ]);
      removed++;
    } catch {
      if (claimedToken)
        await db()
          .prepare(
            "UPDATE chat_upload_sessions SET state='open',lease_token=NULL,lease_at=NULL WHERE attachment_id=? AND lease_token=?",
          )
          .bind(row.id, claimedToken)
          .run()
          .catch(() => {});
    }
  }
  return removed;
}
export async function listAttachments(thread: string, user: string) {
  await owned(thread, user);
  const rows = await db()
    .prepare(
      "SELECT * FROM chat_attachments WHERE thread_id = ? AND user_id = ? ORDER BY created_at, id LIMIT 50",
    )
    .bind(thread, user)
    .all<Row>();
  return rows.results.map(present);
}
export async function uploadAttachment(
  request: Request,
  thread: string,
  user: string,
  guest = false,
  beforeWrite?: () => Promise<void>,
) {
  await owned(thread, user);
  const url = new URL(request.url);
  const name = (url.searchParams.get("name") || "")
    .replace(/[\u0000-\u001f/\\]/g, "_")
    .slice(0, 200);
  const mime = (
    request.headers.get("content-type") || "application/octet-stream"
  )
    .split(";")[0]
    .toLowerCase();
  const allowed =
    /\.(pdf|pptx|docx|txt|md|csv|png|jpe?g|webp|gif|mp4|webm|mov)$/i.test(name);
  if (/\.(mp4|webm|mov)$/i.test(name)) {
    const duration = Number(url.searchParams.get("duration"));
    if (!Number.isFinite(duration) || duration <= 0 || duration > 600)
      throw new FinalsError(
        "Video duration must be between 0 and 600 seconds.",
      );
  }
  if (!name || !allowed || !request.body)
    throw new FinalsError("Choose a supported file.", 415);
  const length = Number(request.headers.get("content-length"));
  const maxFile = guest ? GUEST_MAX_FILE_BYTES : MAX_FILE;
  if (
    /\.(png|jpe?g|webp|gif)$/i.test(name) &&
    length > Math.min(8 * 1024 * 1024, maxFile)
  )
    throw new FinalsError(
      guest
        ? "Guest files must be 5 MiB or smaller."
        : "Images must be 8 MiB or smaller.",
      413,
    );
  if (!Number.isSafeInteger(length) || length <= 0 || length > maxFile)
    throw new FinalsError(
      guest
        ? "Guest files must be between 1 byte and 5 MiB."
        : "Files must be between 1 byte and 25 MiB.",
      413,
    );
  await beforeWrite?.();
  if (guest) await purgeExpiredGuestUploads().catch(() => {});
  const id = crypto.randomUUID(),
    key = `${guest ? "guest-chat" : "private-chat"}/${crypto.randomUUID()}/${id}`;
  const created = Date.now();
  const cutoff = created - GUEST_UPLOAD_RESERVATION_TTL_MS;
  const stale = staleGuestUploadWhereSql("a");
  let reservation;
  if (guest) {
    const quota = guestAttachmentQuotaSql(user, length, cutoff);
    const globalMax = guestMaxGlobalBytes();
    try {
      reservation = (
        await db().batch([
          ...guestUsageLockStatements(user, created),
          db()
            .prepare(
              `INSERT INTO chat_attachments (id, thread_id, user_id, name, mime_type, size, object_key, status, extracted_text, created_at)
               SELECT ?, ?, ?, ?, ?, ?, ?, 'uploading', NULL, ?
               WHERE EXISTS (SELECT 1 FROM chat_threads WHERE id = ? AND owner_id = ? AND COALESCE(active_run_id, '') != 'deleting')
                 AND ${quota.sql}`,
            )
            .bind(
              id,
              thread,
              user,
              name,
              mime,
              length,
              key,
              created,
              thread,
              user,
              ...quota.args,
            ),
          db()
            .prepare(
              `UPDATE chat_guest_usage SET attachment_files=attachment_files+1,attachment_bytes=attachment_bytes+?,updated_at=?
               WHERE owner_id=? AND EXISTS (SELECT 1 FROM chat_attachments WHERE id=?)`,
            )
            .bind(length, created, user, id),
          db()
            .prepare(
              `UPDATE chat_guest_usage SET attachment_files=attachment_files+1,attachment_bytes=attachment_bytes+?,updated_at=?
               WHERE owner_id=? AND EXISTS (SELECT 1 FROM chat_attachments WHERE id=?)
               RETURNING 1 / CASE WHEN attachment_bytes - (SELECT COALESCE(SUM(a.size),0) FROM chat_attachments a WHERE a.user_id LIKE ? AND ${stale}) > ? THEN 0 ELSE 1 END AS ok`,
            )
            .bind(
              length,
              created,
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
    reservation = await db()
      .prepare(
        "INSERT INTO chat_attachments (id, thread_id, user_id, name, mime_type, size, object_key, status, extracted_text, created_at) SELECT ?, ?, ?, ?, ?, ?, ?, 'uploading', NULL, ? WHERE EXISTS (SELECT 1 FROM chat_threads WHERE id = ? AND owner_id = ? AND COALESCE(active_run_id, '') != 'deleting') AND (SELECT COUNT(*) FROM chat_attachments WHERE thread_id = ? AND user_id = ?) < ?",
      )
      .bind(
        id,
        thread,
        user,
        name,
        mime,
        length,
        key,
        created,
        thread,
        user,
        thread,
        user,
        MAX_FILES,
      )
      .run();
  }
  if (!reservation?.meta.changes)
    throw new FinalsError(
      guest
        ? "Guest file storage limit reached. Delete an existing file or sign in for more space."
        : "A chat can have up to 50 files.",
      guest ? 429 : 400,
    );
  try {
    if (length <= 8 * 1024 * 1024) {
      const fixed = new FixedLengthStream(length);
      await Promise.all([
        bucket().put(key, fixed.readable, {
          httpMetadata: { contentType: mime },
        }),
        request.body.pipeTo(fixed.writable),
      ]);
    } else {
      const upload = await bucket().createMultipartUpload(key, {
        httpMetadata: { contentType: mime },
      });
      const reader = request.body.getReader();
      const parts: R2UploadedPart[] = [];
      let pending = new Uint8Array(8 * 1024 * 1024),
        used = 0,
        total = 0;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > length) throw new Error("File length mismatch");
          let pos = 0;
          while (pos < value.length) {
            const take = Math.min(pending.length - used, value.length - pos);
            pending.set(value.subarray(pos, pos + take), used);
            used += take;
            pos += take;
            if (used === pending.length) {
              parts.push(await upload.uploadPart(parts.length + 1, pending));
              pending = new Uint8Array(8 * 1024 * 1024);
              used = 0;
            }
          }
        }
        if (total !== length) throw new Error("File length mismatch");
        if (used)
          parts.push(
            await upload.uploadPart(
              parts.length + 1,
              pending.subarray(0, used),
            ),
          );
        await upload.complete(parts);
      } catch (error) {
        await upload.abort();
        throw error;
      } finally {
        reader.releaseLock();
      }
    }
    const status = await indexTextAttachment(
      id,
      key,
      name,
      guest ? { owner: user, maxChunks: GUEST_MAX_CHUNKS } : undefined,
    );
    return present({
      id,
      name,
      mime_type: mime,
      size: length,
      object_key: key,
      status,
      created_at: created,
    });
  } catch (error) {
    await bucket().delete(key);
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
          .bind(length, length, rollbackNow, user, id, user),
        db()
          .prepare(
            `UPDATE chat_guest_usage
             SET attachment_files=${clampNonNegativeExpr("attachment_files", "-1")},
                 attachment_bytes=${clampNonNegativeExpr("attachment_bytes", "-?")},
                 updated_at=?
             WHERE owner_id=? AND EXISTS (SELECT 1 FROM chat_attachments WHERE id=? AND user_id=?)`,
          )
          .bind(length, length, rollbackNow, GUEST_GLOBAL_USAGE_OWNER, id, user),
        db()
          .prepare("DELETE FROM chat_attachments WHERE id = ? AND user_id = ?")
          .bind(id, user),
      ]);
    } else {
      await db()
        .prepare("DELETE FROM chat_attachments WHERE id = ? AND user_id = ?")
        .bind(id, user)
        .run();
    }
    throw error;
  }
}
export async function readAttachment(
  request: Request,
  thread: string,
  user: string,
  id: string,
) {
  await owned(thread, user);
  const row = await db()
    .prepare(
      "SELECT * FROM chat_attachments WHERE id = ? AND thread_id = ? AND user_id = ?",
    )
    .bind(id, thread, user)
    .first<Row>();
  if (!row) throw new FinalsError("File not found.", 404);
  const range = request.headers.get("range");
  let offset = 0,
    end = row.size - 1;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match || (!match[1] && !match[2]))
      return new Response(null, {
        status: 416,
        headers: { "Content-Range": `bytes */${row.size}` },
      });
    if (!match[1]) offset = Math.max(0, row.size - Number(match[2]));
    else {
      offset = Number(match[1]);
      if (match[2]) end = Math.min(end, Number(match[2]));
    }
    if (
      offset >= row.size ||
      end < offset ||
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(end)
    )
      return new Response(null, {
        status: 416,
        headers: { "Content-Range": `bytes */${row.size}` },
      });
  }
  const object = await bucket().get(
    row.object_key,
    range ? { range: { offset, length: end - offset + 1 } } : undefined,
  );
  if (!object) throw new FinalsError("File not found.", 404);
  const prefixObject = await bucket().get(row.object_key, {
    range: { offset: 0, length: Math.min(16, row.size) },
  });
  const prefix = prefixObject
    ? new Uint8Array(await prefixObject.arrayBuffer())
    : new Uint8Array();
  const starts = (...values: number[]) =>
    values.every((v, i) => prefix[i] === v);
  let safeType = "";
  if (/\.pdf$/i.test(row.name) && starts(37, 80, 68, 70, 45))
    safeType = "application/pdf";
  else if (/\.png$/i.test(row.name) && starts(137, 80, 78, 71, 13, 10, 26, 10))
    safeType = "image/png";
  else if (/\.jpe?g$/i.test(row.name) && starts(255, 216, 255))
    safeType = "image/jpeg";
  else if (/\.gif$/i.test(row.name) && starts(71, 73, 70, 56))
    safeType = "image/gif";
  else if (
    /\.webp$/i.test(row.name) &&
    starts(82, 73, 70, 70) &&
    prefix[8] === 87 &&
    prefix[9] === 69 &&
    prefix[10] === 66 &&
    prefix[11] === 80
  )
    safeType = "image/webp";
  else if (
    /\.(mp4|mov)$/i.test(row.name) &&
    prefix.length >= 12 &&
    prefix[4] === 102 &&
    prefix[5] === 116 &&
    prefix[6] === 121 &&
    prefix[7] === 112
  )
    safeType = /\.mov$/i.test(row.name) ? "video/quicktime" : "video/mp4";
  else if (/\.webm$/i.test(row.name) && starts(26, 69, 223, 163))
    safeType = "video/webm";
  if (new URL(request.url).searchParams.get("download") === "1") safeType = "";
  const headers = new Headers({
    "Content-Type": safeType || "application/octet-stream",
    "Content-Length": String(end - offset + 1),
    "Content-Disposition": `${safeType ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(row.name)}`,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, no-store",
    "Accept-Ranges": "bytes",
  });
  if (range) headers.set("Content-Range", `bytes ${offset}-${end}/${row.size}`);
  return new Response(object.body, { status: range ? 206 : 200, headers });
}

export async function deleteAttachment(
  thread: string,
  user: string,
  id: string,
) {
  await owned(thread, user);
  const row = await db()
    .prepare(
      "SELECT * FROM chat_attachments WHERE id = ? AND thread_id = ? AND user_id = ?",
    )
    .bind(id, thread, user)
    .first<Row>();
  if (!row) throw new FinalsError("File not found.", 404);
  const upload = await db()
    .prepare(
      "SELECT upload_id, state FROM chat_upload_sessions WHERE attachment_id = ?",
    )
    .bind(id)
    .first<{ upload_id: string; state: string }>();
  const token = crypto.randomUUID();
  if (upload) {
    const now = Date.now();
    const lock = await db()
      .prepare(
        "UPDATE chat_upload_sessions SET state='deleting', lease_token=?, lease_at=? WHERE attachment_id=? AND (state IN ('open','complete') OR (state IN ('part','completing','deleting') AND lease_at < ?))",
      )
      .bind(token, now, id, now - UPLOAD_LEASE_MS)
      .run();
    if (!lock.meta.changes)
      throw new FinalsError("Upload operation is in progress.", 409);
  }
  try {
    if (
      upload &&
      upload.state !== "complete" &&
      !(await bucket().head(row.object_key))
    )
      await abortMultipartUploadIfExists(row.object_key, upload.upload_id);
    const shards = await db()
      .prepare(
        "SELECT object_key FROM chat_vector_shards WHERE attachment_id = ?",
      )
      .bind(id)
      .all<{ object_key: string }>();
    for (const shard of shards.results) await bucket().delete(shard.object_key);
    await bucket().delete(row.object_key);
    const deleteStatements = [];
    if (isGuestOwner(user)) {
      const now = Date.now();
      const chunkCountSql =
        "(SELECT COUNT(*) FROM chat_attachment_chunks WHERE attachment_id=?)";
      const chunkCharsSql =
        "(SELECT COALESCE(SUM(length(content)),0) FROM chat_attachment_chunks WHERE attachment_id=?)";
      const guard =
        "EXISTS (SELECT 1 FROM chat_attachments WHERE id=? AND thread_id=? AND user_id=?)";
      const decrementSql =
        `UPDATE chat_guest_usage SET ` +
        `attachment_files=${clampNonNegativeExpr("attachment_files", "-1")},` +
        `attachment_bytes=${clampNonNegativeExpr("attachment_bytes", "-?")},` +
        `attachment_chunks=${clampNonNegativeExpr("attachment_chunks", `-${chunkCountSql}`)},` +
        `attachment_chunk_chars=${clampNonNegativeExpr("attachment_chunk_chars", `-${chunkCharsSql}`)},` +
        `updated_at=? WHERE owner_id=? AND ${guard}`;
      deleteStatements.push(
        ...guestUsageLockStatements(user, now),
        db()
          .prepare(decrementSql)
          .bind(
            row.size,
            row.size,
            id,
            id,
            id,
            id,
            now,
            user,
            id,
            thread,
            user,
          ),
        db()
          .prepare(decrementSql)
          .bind(
            row.size,
            row.size,
            id,
            id,
            id,
            id,
            now,
            GUEST_GLOBAL_USAGE_OWNER,
            id,
            thread,
            user,
          ),
      );
    }
    deleteStatements.push(
      db()
        .prepare("DELETE FROM chat_vector_shards WHERE attachment_id = ?")
        .bind(id),
      db()
        .prepare("DELETE FROM chat_upload_parts WHERE attachment_id = ?")
        .bind(id),
      db()
        .prepare("DELETE FROM chat_upload_sessions WHERE attachment_id = ?")
        .bind(id),
      db()
        .prepare("DELETE FROM chat_attachment_chunks WHERE attachment_id = ?")
        .bind(id),
      db()
        .prepare(
          "DELETE FROM chat_attachments WHERE id = ? AND thread_id = ? AND user_id = ?",
        )
        .bind(id, thread, user),
    );
    await db().batch(deleteStatements);
  } catch (error) {
    if (upload)
      await db()
        .prepare(
          "UPDATE chat_upload_sessions SET state='open', lease_token=NULL, lease_at=NULL WHERE attachment_id=? AND lease_token=?",
        )
        .bind(id, token)
        .run();
    throw error;
  }
}

export type ExtractPage = {
  content: string;
  locator?: { page?: number; slide?: number; section?: string };
};

function guestChunksInsert(
  owner: string,
  attachmentId: string,
  rows: {
    id: string;
    ordinal: number;
    content: string;
    locator: string;
  }[],
  range: { start?: number; end?: number },
  incomingChars: number,
  maxChunks = GUEST_MAX_CHUNKS,
) {
  const now = Date.now();
  const opId = crypto.randomUUID();
  const hasRange = range.start !== undefined && range.end !== undefined;
  const rangeWhere = hasRange
    ? "attachment_id=? AND ordinal>=? AND ordinal<?"
    : "attachment_id=?";
  const rangeArgs = hasRange
    ? [attachmentId, range.start, range.end]
    : [attachmentId];
  const existingCountSql = `(SELECT COUNT(*) FROM chat_attachment_chunks WHERE ${rangeWhere})`;
  const existingCharsSql = `(SELECT COALESCE(SUM(length(content)),0) FROM chat_attachment_chunks WHERE ${rangeWhere})`;
  const deltaCountSql = `(? - ${existingCountSql})`;
  const deltaCharsSql = `(? - ${existingCharsSql})`;
  const incomingCount = rows.length;
  const globalMaxChunks = guestMaxGlobalChunks();
  const globalMaxChunkChars = guestMaxGlobalChunkChars();
  const rowSql = rows
    .map(
      () =>
        "SELECT ? AS id, ? AS attachment_id, ? AS ordinal, ? AS content, ? AS locator",
    )
    .join(" UNION ALL ");
  const rowArgs: unknown[] = [];
  for (const row of rows)
    rowArgs.push(
      row.id,
      attachmentId,
      row.ordinal,
      row.content,
      row.locator,
    );
  const ownerUpdate = db()
    .prepare(
      `UPDATE chat_guest_usage
       SET attachment_chunks=${clampNonNegativeExpr("attachment_chunks", deltaCountSql)},
           attachment_chunk_chars=${clampNonNegativeExpr("attachment_chunk_chars", deltaCharsSql)},
           last_op=?,
           updated_at=?
       WHERE owner_id=?
         AND attachment_chunks + ${deltaCountSql} <= ?
         AND attachment_chunk_chars + ${deltaCharsSql} <= ?
         AND COALESCE((SELECT attachment_chunks FROM chat_guest_usage WHERE owner_id=?),0) + ${deltaCountSql} <= ?
         AND COALESCE((SELECT attachment_chunk_chars FROM chat_guest_usage WHERE owner_id=?),0) + ${deltaCharsSql} <= ?`,
    )
    .bind(
      incomingCount,
      ...rangeArgs,
      incomingCount,
      ...rangeArgs,
      incomingChars,
      ...rangeArgs,
      incomingChars,
      ...rangeArgs,
      opId,
      now,
      owner,
      incomingCount,
      ...rangeArgs,
      maxChunks,
      incomingChars,
      ...rangeArgs,
      GUEST_MAX_CHUNK_CHARS,
      GUEST_GLOBAL_USAGE_OWNER,
      incomingCount,
      ...rangeArgs,
      globalMaxChunks,
      GUEST_GLOBAL_USAGE_OWNER,
      incomingChars,
      ...rangeArgs,
      globalMaxChunkChars,
    );
  const globalUpdate = db()
    .prepare(
      `UPDATE chat_guest_usage
       SET attachment_chunks=${clampNonNegativeExpr("attachment_chunks", deltaCountSql)},
           attachment_chunk_chars=${clampNonNegativeExpr("attachment_chunk_chars", deltaCharsSql)},
           updated_at=?
       WHERE owner_id=?
         AND EXISTS (SELECT 1 FROM chat_guest_usage WHERE owner_id=? AND last_op=?)
       RETURNING 1 / CASE WHEN attachment_chunks > ? OR attachment_chunk_chars > ? THEN 0 ELSE 1 END AS ok`,
    )
    .bind(
      incomingCount,
      ...rangeArgs,
      incomingCount,
      ...rangeArgs,
      incomingChars,
      ...rangeArgs,
      incomingChars,
      ...rangeArgs,
      now,
      GUEST_GLOBAL_USAGE_OWNER,
      owner,
      opId,
      globalMaxChunks,
      globalMaxChunkChars,
    );
  const incoming = db()
    .prepare(
      `INSERT INTO chat_attachment_chunks(id,attachment_id,ordinal,content,locator)
       SELECT id,attachment_id,ordinal,content,locator FROM (${rowSql}) AS incoming
       WHERE EXISTS (SELECT 1 FROM chat_guest_usage WHERE owner_id=? AND last_op=?)
       ON CONFLICT(attachment_id,ordinal) DO UPDATE SET content=excluded.content,locator=excluded.locator`,
    )
    .bind(...rowArgs, owner, opId);
  return db().batch([
    ...guestUsageLockStatements(owner, now),
    ownerUpdate,
    globalUpdate,
    incoming,
  ]);
}

export async function saveExtractedPages(
  thread: string,
  user: string,
  id: string,
  pages: ExtractPage[],
  offset: number,
  done: boolean,
  guest = false,
  beforeWrite?: () => Promise<void>,
) {
  await owned(thread, user);
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > 10000 ||
    pages.length > 100 ||
    pages.some(
      (p) =>
        typeof p.content !== "string" ||
        p.content.length > 20000 ||
        (p.locator &&
          (typeof p.locator !== "object" ||
            (p.locator.page !== undefined &&
              (!Number.isSafeInteger(p.locator.page) || p.locator.page < 1)) ||
            (p.locator.slide !== undefined &&
              (!Number.isSafeInteger(p.locator.slide) ||
                p.locator.slide < 1)) ||
            (p.locator.section !== undefined &&
              (typeof p.locator.section !== "string" ||
                p.locator.section.length > 200)))),
    )
  )
    throw new FinalsError("Invalid extracted pages.");
  if (
    guest &&
    (offset > GUEST_MAX_EXTRACT_OFFSET ||
      pages.length > GUEST_MAX_EXTRACT_PAGES ||
      offset + pages.length > GUEST_MAX_CHUNKS)
  )
    throw new FinalsError(
      "Guest document extraction limit exceeded. Sign in to upload larger documents.",
      403,
    );
  const row = await db()
    .prepare(
      "SELECT id FROM chat_attachments WHERE id = ? AND thread_id = ? AND user_id = ? AND status != 'uploading'",
    )
    .bind(id, thread, user)
    .first();
  if (!row) throw new FinalsError("File not found.", 404);
  await beforeWrite?.();
  if (guest && pages.length) {
    const rows = pages.map((page, i) => ({
      id: crypto.randomUUID(),
      ordinal: offset + i,
      content: page.content,
      locator: JSON.stringify(page.locator ?? {}),
    }));
    const chars = pages.reduce(
      (total, page) => total + charLength(page.content),
      0,
    );
    let result;
    try {
      result = await guestChunksInsert(
        user,
        id,
        rows,
        { start: offset, end: offset + pages.length },
        chars,
      );
    } catch (error) {
      if (isGuestQuotaAbortError(error))
        throw new FinalsError(
          "Guest document extraction limit reached. Delete an existing file or sign in for more space.",
          429,
        );
      throw error;
    }
    if (Number(result[5]?.meta.changes ?? 0) !== pages.length)
      throw new FinalsError(
        "Guest document extraction limit reached. Delete an existing file or sign in for more space.",
        429,
      );
  } else if (!guest) {
    const statements = pages.map((page, i) =>
      db()
        .prepare(
          "INSERT INTO chat_attachment_chunks (id, attachment_id, ordinal, content, locator) VALUES (?, ?, ?, ?, ?) ON CONFLICT (attachment_id, ordinal) DO UPDATE SET content = excluded.content, locator = excluded.locator",
        )
        .bind(
          crypto.randomUUID(),
          id,
          offset + i,
          page.content,
          JSON.stringify(page.locator ?? {}),
        ),
    );
    statements.push(
      db()
        .prepare(
          "UPDATE chat_attachments SET status = ? WHERE id = ? AND thread_id = ? AND user_id = ?",
        )
        .bind(done ? "ready" : "processing", id, thread, user),
    );
    await db().batch(statements);
    return;
  }
  await db()
    .prepare(
      "UPDATE chat_attachments SET status = ? WHERE id = ? AND thread_id = ? AND user_id = ?",
    )
    .bind(done ? "ready" : "processing", id, thread, user)
    .run();
}

export async function indexTextAttachment(
  id: string,
  key: string,
  name: string,
  guestQuota?: { owner: string; maxChunks: number },
) {
  if (!/\.(txt|md|csv)$/i.test(name)) {
    await db()
      .prepare("UPDATE chat_attachments SET status='uploaded' WHERE id=?")
      .bind(id)
      .run();
    return "uploaded";
  }
  const object = await bucket().get(key, {
    range: { offset: 0, length: 1_000_000 },
  });
  if (!object) throw new FinalsError("File not found.", 404);
  const text = (await object.text()).slice(0, 1000000);
  const chunks: string[] = text.match(/[\s\S]{1,4000}/g) ?? [];
  if (guestQuota) {
    if (chunks.length) {
      const rows = chunks.map((content, ordinal) => ({
        id: crypto.randomUUID(),
        ordinal,
        content,
        locator: JSON.stringify({ section: `Section ${ordinal + 1}` }),
      }));
      const chars = chunks.reduce(
        (total, content) => total + charLength(content),
        0,
      );
      let result;
      try {
        result = await guestChunksInsert(
          guestQuota.owner,
          id,
          rows,
          {},
          chars,
          guestQuota.maxChunks,
        );
      } catch (error) {
        if (isGuestQuotaAbortError(error))
          throw new FinalsError(
            "Guest document extraction limit reached. Delete an existing file or sign in for more space.",
            429,
          );
        throw error;
      }
      if (Number(result[5]?.meta.changes ?? 0) !== chunks.length)
        throw new FinalsError(
          "Guest document extraction limit reached. Delete an existing file or sign in for more space.",
          429,
        );
    }
    await db()
      .prepare("UPDATE chat_attachments SET status='ready' WHERE id=?")
      .bind(id)
      .run();
    return "ready";
  }
  const statements = chunks.map((content, ordinal) =>
    db()
      .prepare(
        "INSERT INTO chat_attachment_chunks (id,attachment_id,ordinal,content,locator) VALUES (?,?,?,?,?) ON CONFLICT (attachment_id,ordinal) DO UPDATE SET content=excluded.content,locator=excluded.locator",
      )
      .bind(
        crypto.randomUUID(),
        id,
        ordinal,
        content,
        JSON.stringify({ section: `Section ${ordinal + 1}` }),
      ),
  );
  statements.push(
    db()
      .prepare("UPDATE chat_attachments SET status='ready' WHERE id=?")
      .bind(id),
  );
  await db().batch(statements);
  return "ready";
}
