import { bucket, db, FinalsError } from "@/lib/finals/db";
import {
  GUEST_UPLOAD_RESERVATION_TTL_MS,
  activeGuestAttachmentSql,
  guestQuotaLock,
  ownerMatcherForTier,
  quotaLockScopeForTier,
  quotaPolicyForTier,
  type ChatQuotaTier,
  type QuotaSql,
} from "./guest-limits";
import {
  abortMultipartUploadIfExists,
  UPLOAD_LEASE_MS,
} from "@/lib/chat/multipart";
import { isMissingMultipartUploadError } from "@/lib/r2-multipart-abort";
import { encodeUploadLeaseToken } from "./upload-lease";

const MAX_FILE = 25 * 1024 * 1024;
const MAX_FILES = 50;
export type AttachmentSummaryRow = {
  id: string;
  name: string;
  mime_type: string;
  size: number;
  status: string;
  created_at: number;
};
type Row = AttachmentSummaryRow & {
  object_key: string;
};

async function owned(thread: string, user: string) {
  const row = await db()
    .prepare("SELECT id FROM chat_threads WHERE id = ? AND owner_id = ?")
    .bind(thread, user)
    .first();
  if (!row) throw new FinalsError("Chat not found.", 404);
}
export function presentAttachment(row: AttachmentSummaryRow) {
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
  object_key: string;
  upload_id: string | null;
  state: string | null;
};

async function deleteAttachmentR2Keys(
  objectKey: string,
  shardKeys: readonly string[],
) {
  const r2Keys = [...new Set([objectKey, ...shardKeys].filter(Boolean))];
  for (let i = 0; i < r2Keys.length; i += 1000) {
    const chunk = r2Keys.slice(i, i + 1000);
    await bucket()
      .delete(chunk.length === 1 ? chunk[0] : chunk)
      .catch(() => {});
  }
}

export async function purgeExpiredUploads(
  tier: "guest" | "tutor-account" = "guest",
  now = Date.now(),
  limit = 5,
) {
  const cutoff = now - GUEST_UPLOAD_RESERVATION_TTL_MS;
  const { results } = await db()
    .prepare(
      `SELECT a.id,a.thread_id,a.user_id,a.object_key,s.upload_id,s.state
       FROM chat_attachments a
       LEFT JOIN chat_upload_sessions s ON s.attachment_id=a.id
       WHERE a.quota_tier=? AND a.status='uploading' AND (
         (s.attachment_id IS NULL AND a.created_at < ?)
         OR (s.state='open' AND s.created_at < ?)
         OR (s.state IN ('part','completing','deleting') AND (s.lease_at IS NULL OR s.lease_at < ?))
       )
       ORDER BY a.created_at LIMIT ?`,
    )
    .bind(tier, cutoff, cutoff, cutoff, limit)
    .all<StaleUpload>();
  let removed = 0;
  for (const row of results) {
    let claimedToken: string | undefined;
    try {
      if (row.state === null) {
        const claimed = await db()
          .prepare(
            `DELETE FROM chat_attachments
             WHERE id=? AND user_id=? AND status='uploading' AND created_at<?
               AND NOT EXISTS (SELECT 1 FROM chat_upload_sessions s WHERE s.attachment_id=chat_attachments.id)
             RETURNING id`,
          )
          .bind(row.id, row.user_id, cutoff)
          .first<{ id: string }>();
        if (!claimed) continue;
        const shards = await db()
          .prepare("SELECT object_key FROM chat_vector_shards WHERE attachment_id=?")
          .bind(row.id)
          .all<{ object_key: string }>();
        await deleteAttachmentR2Keys(
          row.object_key,
          shards.results.map((shard) => shard.object_key),
        );
        await db().batch([
          db()
            .prepare("DELETE FROM chat_vector_shards WHERE attachment_id=?")
            .bind(row.id),
          db()
            .prepare("DELETE FROM chat_attachment_chunks WHERE attachment_id=?")
            .bind(row.id),
        ]);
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
      await deleteAttachmentR2Keys(
        row.object_key,
        shards.results.map((shard) => shard.object_key),
      );
      await db().batch([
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
export function listAttachmentsStatement(thread: string, user: string) {
  return db()
    .prepare(
      `SELECT id, name, mime_type, size, status, created_at FROM chat_attachments
       WHERE thread_id = ? AND user_id = ?
         AND EXISTS (SELECT 1 FROM chat_threads WHERE id = ? AND owner_id = ?)
       ORDER BY created_at, id LIMIT 50`,
    )
    .bind(thread, user, thread, user);
}
export async function listAttachments(thread: string, user: string) {
  await owned(thread, user);
  const rows = await listAttachmentsStatement(thread, user).all<AttachmentSummaryRow>();
  return rows.results.map(presentAttachment);
}
export async function reserveAttachmentSlot({
  thread,
  user,
  name,
  mime,
  size,
  tier = "private-chat",
  beforeWrite,
  signedInLimitMessage,
}: {
  thread: string;
  user: string;
  name: string;
  mime: string;
  size: number;
  tier?: ChatQuotaTier;
  beforeWrite?: () => Promise<void>;
  signedInLimitMessage: string;
}) {
  await beforeWrite?.();
  const policy = quotaPolicyForTier(tier);
  const id = crypto.randomUUID(),
    prefix = policy ? policy.r2Prefix : "private-chat",
    key = `${prefix}/${crypto.randomUUID()}/${id}`;
  const created = Date.now();
  const cutoff = created - GUEST_UPLOAD_RESERVATION_TTL_MS;
  const active = activeGuestAttachmentSql("a");
  let reservation;
  if (policy) {
    const ownerMatch = ownerMatcherForTier(policy.tier, user, "a");
    const globalFileClause =
      policy.maxGlobalFiles !== null
        ? ` AND (SELECT COUNT(*) FROM chat_attachments a WHERE a.quota_tier = ? AND ${active}) < ?`
        : "";
    const globalFileArgs =
      policy.maxGlobalFiles !== null
        ? [policy.tier, cutoff, cutoff, cutoff, policy.maxGlobalFiles]
        : [];
    reservation = (
      await db().batch([
        guestQuotaLock(quotaLockScopeForTier(policy.tier)),
        db()
          .prepare(
            `INSERT INTO chat_attachments (id, thread_id, user_id, name, mime_type, size, object_key, status, extracted_text, created_at)
             SELECT ?, ?, ?, ?, ?, ?, ?, 'uploading', NULL, ?
             WHERE EXISTS (SELECT 1 FROM chat_threads WHERE id = ? AND owner_id = ? AND COALESCE(active_run_id, '') != 'deleting')
               AND (SELECT COUNT(*) FROM chat_attachments a WHERE ${ownerMatch.sql} AND ${active}) < ?
               AND (SELECT COALESCE(SUM(a.size), 0) FROM chat_attachments a WHERE ${ownerMatch.sql} AND ${active}) + ? <= ?${globalFileClause}
               AND (SELECT COALESCE(SUM(a.size), 0) FROM chat_attachments a WHERE a.quota_tier = ? AND ${active}) + ? <= ?`,
          )
          .bind(
            id,
            thread,
            user,
            name,
            mime,
            size,
            key,
            created,
            thread,
            user,
            ...ownerMatch.values,
            cutoff,
            cutoff,
            cutoff,
            policy.maxFiles,
            ...ownerMatch.values,
            cutoff,
            cutoff,
            cutoff,
            size,
            policy.maxOwnerBytes,
            ...globalFileArgs,
            policy.tier,
            cutoff,
            cutoff,
            cutoff,
            size,
            policy.maxGlobalBytes,
          ),
      ])
    )[1];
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
        size,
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
      tier === "guest"
        ? "Guest file storage limit reached. Delete an existing file or sign in for more space."
        : tier === "tutor-account"
          ? "Tutor Chat file storage limit reached. Delete old threads or files to free space."
          : signedInLimitMessage,
      policy ? 429 : 400,
    );
  return { id, key, created };
}
export async function uploadAttachment(
  request: Request,
  thread: string,
  user: string,
  tier: ChatQuotaTier = "private-chat",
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
  const policy = quotaPolicyForTier(tier);
  const maxFile = policy ? policy.maxFileBytes : MAX_FILE;
  const maxImage = Math.min(8 * 1024 * 1024, maxFile);
  if (/\.(png|jpe?g|webp|gif)$/i.test(name) && length > maxImage)
    throw new FinalsError(
      tier === "guest"
        ? "Guest files must be 5 MiB or smaller."
        : `Images must be ${Math.max(1, Math.floor(maxImage / (1024 * 1024)))} MiB or smaller.`,
      413,
    );
  if (!Number.isSafeInteger(length) || length <= 0 || length > maxFile)
    throw new FinalsError(
      tier === "guest"
        ? "Guest files must be between 1 byte and 5 MiB."
        : tier === "tutor-account"
          ? `Tutor Chat files must be between 1 byte and ${Math.max(1, Math.floor(maxFile / (1024 * 1024)))} MiB.`
          : "Files must be between 1 byte and 25 MiB.",
      413,
    );
  const { id, key, created } = await reserveAttachmentSlot({
    thread,
    user,
    name,
    mime,
    size: length,
    tier,
    beforeWrite,
    signedInLimitMessage: "A chat can have up to 50 files.",
  });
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
      const leaseToken = encodeUploadLeaseToken(crypto.randomUUID(), key);
      let sessionInserted = false;
      let completed = false;
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        await db()
          .prepare(
            "INSERT INTO chat_upload_sessions (attachment_id, upload_id, state, created_at, lease_token, lease_at) VALUES (?, ?, 'part', ?, ?, ?)",
          )
          .bind(id, upload.uploadId, created, leaseToken, created)
          .run();
        sessionInserted = true;
        reader = request.body.getReader();
        const parts: R2UploadedPart[] = [];
        let pending = new Uint8Array(8 * 1024 * 1024),
          used = 0,
          total = 0;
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
        completed = true;
      } catch (error) {
        if (!completed) {
          let aborted = false;
          try {
            await upload.abort();
            aborted = true;
          } catch (abortError) {
            if (isMissingMultipartUploadError(abortError)) {
              aborted = true;
            } else {
              console.warn("chat_upload_multipart_abort_failed", {
                attachmentId: id,
                objectKey: key,
                error:
                  abortError instanceof Error
                    ? abortError.message
                    : String(abortError),
              });
            }
          }
          if (sessionInserted) {
            try {
              if (aborted) {
                await db()
                  .prepare(
                    "DELETE FROM chat_upload_sessions WHERE attachment_id = ?",
                  )
                  .bind(id)
                  .run();
              } else {
                await db()
                  .prepare(
                    "UPDATE chat_upload_sessions SET state = 'deleting', lease_token = ?, lease_at = ? WHERE attachment_id = ?",
                  )
                  .bind(leaseToken, Date.now(), id)
                  .run();
              }
            } catch (sessionError) {
              console.warn("chat_upload_session_cleanup_failed", {
                attachmentId: id,
                objectKey: key,
                aborted,
                error:
                  sessionError instanceof Error
                    ? sessionError.message
                    : String(sessionError),
              });
            }
          }
        }
        throw error;
      } finally {
        reader?.releaseLock();
      }
      await db()
        .prepare("DELETE FROM chat_upload_sessions WHERE attachment_id = ?")
        .bind(id)
        .run();
    }
    const status = await indexTextAttachment(
      id,
      key,
      name,
      policy ? { owner: user, tier: policy.tier } : undefined,
    );
    return presentAttachment({
      id,
      name,
      mime_type: mime,
      size: length,
      status,
      created_at: created,
    });
  } catch (error) {
    await db().batch([
      db()
        .prepare("DELETE FROM chat_attachment_chunks WHERE attachment_id = ?")
        .bind(id),
      db()
        .prepare("DELETE FROM chat_attachments WHERE id = ? AND user_id = ?")
        .bind(id, user),
    ]);
    try {
      await bucket().delete(key);
    } catch (cleanupError) {
      console.warn("chat_upload_r2_cleanup_failed", {
        attachmentId: id,
        objectKey: key,
        error:
          cleanupError instanceof Error
            ? cleanupError.message
            : String(cleanupError),
      });
    }
    throw error;
  }
}

const INLINE_SNIFFABLE_RE = /\.(pdf|png|jpe?g|gif|webp|mp4|mov|webm)$/i;

function sniffSafeMimeType(name: string, prefix: Uint8Array): string {
  const starts = (...values: number[]) =>
    prefix.length >= values.length && values.every((v, i) => prefix[i] === v);
  if (/\.pdf$/i.test(name) && starts(37, 80, 68, 70, 45))
    return "application/pdf";
  if (/\.png$/i.test(name) && starts(137, 80, 78, 71, 13, 10, 26, 10))
    return "image/png";
  if (/\.jpe?g$/i.test(name) && starts(255, 216, 255)) return "image/jpeg";
  if (/\.gif$/i.test(name) && starts(71, 73, 70, 56)) return "image/gif";
  if (
    /\.webp$/i.test(name) &&
    prefix.length >= 12 &&
    starts(82, 73, 70, 70) &&
    prefix[8] === 87 &&
    prefix[9] === 69 &&
    prefix[10] === 66 &&
    prefix[11] === 80
  )
    return "image/webp";
  if (
    /\.(mp4|mov)$/i.test(name) &&
    prefix.length >= 12 &&
    prefix[4] === 102 &&
    prefix[5] === 116 &&
    prefix[6] === 121 &&
    prefix[7] === 112
  )
    return /\.mov$/i.test(name) ? "video/quicktime" : "video/mp4";
  if (/\.webm$/i.test(name) && starts(26, 69, 223, 163)) return "video/webm";
  return "";
}

async function peekStreamPrefix(
  body: ReadableStream<Uint8Array>,
  maxBytes = 16,
): Promise<{ prefix: Uint8Array; stream: ReadableStream<Uint8Array> }> {
  const reader = body.getReader();
  const buffered: Uint8Array[] = [];
  let bufferedBytes = 0;
  let readerDone = false;
  try {
    while (bufferedBytes < maxBytes) {
      const { value, done } = await reader.read();
      if (done) {
        readerDone = true;
        break;
      }
      if (value && value.byteLength > 0) {
        buffered.push(value);
        bufferedBytes += value.byteLength;
      }
    }
  } catch (error) {
    reader.releaseLock();
    throw error;
  }

  const prefixLen = Math.min(maxBytes, bufferedBytes);
  const prefix = new Uint8Array(prefixLen);
  let copied = 0;
  for (const chunk of buffered) {
    if (copied >= prefixLen) break;
    const take = Math.min(prefixLen - copied, chunk.byteLength);
    prefix.set(chunk.subarray(0, take), copied);
    copied += take;
  }

  if (readerDone) {
    reader.releaseLock();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of buffered) controller.enqueue(chunk);
        controller.close();
      },
    });
    return { prefix, stream };
  }

  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index < buffered.length) {
        controller.enqueue(buffered[index++]);
        return;
      }
      try {
        const { value, done } = await reader.read();
        if (done) {
          reader.releaseLock();
          controller.close();
          return;
        }
        if (value && value.byteLength > 0) controller.enqueue(value);
      } catch (error) {
        reader.releaseLock();
        controller.error(error);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        reader.releaseLock();
      }
    },
  });
  return { prefix, stream };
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
  const forceDownload =
    new URL(request.url).searchParams.get("download") === "1";
  const shouldSniff = !forceDownload && INLINE_SNIFFABLE_RE.test(row.name);
  let safeType = "";
  let body: BodyInit | null = object.body;
  if (shouldSniff) {
    const rangeLength = end - offset + 1;
    if (offset === 0 && (!range || rangeLength >= 16)) {
      if (object.body) {
        const peeked = await peekStreamPrefix(object.body, 16);
        safeType = sniffSafeMimeType(row.name, peeked.prefix);
        body = peeked.stream;
      }
    } else {
      const prefixObject = await bucket().get(row.object_key, {
        range: { offset: 0, length: Math.min(16, row.size) },
      });
      const prefix = prefixObject
        ? new Uint8Array(await prefixObject.arrayBuffer())
        : new Uint8Array();
      safeType = sniffSafeMimeType(row.name, prefix);
    }
  }
  const headers = new Headers({
    "Content-Type": safeType || "application/octet-stream",
    "Content-Length": String(end - offset + 1),
    "Content-Disposition": `${safeType ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(row.name)}`,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, no-store",
    "Accept-Ranges": "bytes",
  });
  if (range) headers.set("Content-Range", `bytes ${offset}-${end}/${row.size}`);
  return new Response(body, { status: range ? 206 : 200, headers });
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
  const leaseToken = upload
    ? encodeUploadLeaseToken(token, row.object_key)
    : token;
  if (upload) {
    const now = Date.now();
    const lock = await db()
      .prepare(
        "UPDATE chat_upload_sessions SET state='deleting', lease_token=?, lease_at=? WHERE attachment_id=? AND (state IN ('open','complete') OR (state IN ('part','completing','deleting') AND lease_at < ?))",
      )
      .bind(leaseToken, now, id, now - UPLOAD_LEASE_MS)
      .run();
    if (!lock.meta.changes)
      throw new FinalsError("Upload operation is in progress.", 409);
  }
  const keepSession = Boolean(
    upload && upload.state !== "complete" && upload.upload_id,
  );
  let r2Keys: string[] = [];
  try {
    const shards = await db()
      .prepare(
        "SELECT object_key FROM chat_vector_shards WHERE attachment_id = ?",
      )
      .bind(id)
      .all<{ object_key: string }>();
    r2Keys = [
      ...new Set(
        [row.object_key, ...shards.results.map((shard) => shard.object_key)].filter(
          Boolean,
        ),
      ),
    ];
    const statements = [
      db()
        .prepare("DELETE FROM chat_vector_shards WHERE attachment_id = ?")
        .bind(id),
      db()
        .prepare("DELETE FROM chat_upload_parts WHERE attachment_id = ?")
        .bind(id),
      db()
        .prepare("DELETE FROM chat_attachment_chunks WHERE attachment_id = ?")
        .bind(id),
      db()
        .prepare(
          "DELETE FROM chat_attachments WHERE id = ? AND thread_id = ? AND user_id = ?",
        )
        .bind(id, thread, user),
    ];
    if (!keepSession)
      statements.splice(
        2,
        0,
        db()
          .prepare("DELETE FROM chat_upload_sessions WHERE attachment_id = ?")
          .bind(id),
      );
    await db().batch(statements);
  } catch (error) {
    if (upload)
      await db()
        .prepare(
          "UPDATE chat_upload_sessions SET state='open', lease_token=NULL, lease_at=NULL WHERE attachment_id=? AND lease_token=?",
        )
        .bind(id, leaseToken)
        .run();
    throw error;
  }
  if (keepSession && upload) {
    try {
      await abortMultipartUploadIfExists(row.object_key, upload.upload_id);
      await db()
        .prepare(
          "DELETE FROM chat_upload_sessions WHERE attachment_id=? AND lease_token=?",
        )
        .bind(id, leaseToken)
        .run();
    } catch (error) {
      console.warn("chat_attachment_multipart_abort_failed", {
        attachmentId: id,
        objectKey: row.object_key,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  for (let i = 0; i < r2Keys.length; i += 1000) {
    const chunk = r2Keys.slice(i, i + 1000);
    try {
      await bucket().delete(chunk);
    } catch (error) {
      console.warn("chat_attachment_r2_delete_failed", {
        attachmentId: id,
        count: chunk.length,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

export type ExtractPage = {
  content: string;
  locator?: { page?: number; slide?: number; section?: string };
};

function chunkQuotaSql(
  tier: "guest" | "tutor-account",
  owner: string,
  excludeRange: { attachmentId: string; start?: number; end?: number },
  incomingCount: number,
  incomingChars: number,
): QuotaSql {
  const policy = quotaPolicyForTier(tier)!;
  const ownerMatch = ownerMatcherForTier(tier, owner, "a");
  const args: unknown[] = [];
  const exclusion = () => {
    if (
      excludeRange.start !== undefined &&
      excludeRange.end !== undefined
    ) {
      args.push(
        excludeRange.attachmentId,
        excludeRange.start,
        excludeRange.end,
      );
      return " AND NOT (c.attachment_id=? AND c.ordinal>=? AND c.ordinal<?)";
    }
    args.push(excludeRange.attachmentId);
    return " AND c.attachment_id!=?";
  };
  const ownerClause = (metric: string) => {
    let sql = `(SELECT ${metric} FROM chat_attachment_chunks c JOIN chat_attachments a ON a.id=c.attachment_id WHERE ${ownerMatch.sql}`;
    args.push(...ownerMatch.values);
    sql += exclusion() + ")";
    return sql;
  };
  const globalClause = (metric: string) => {
    let sql = `(SELECT ${metric} FROM chat_attachment_chunks c JOIN chat_attachments a ON a.id=c.attachment_id WHERE a.quota_tier = ?`;
    args.push(policy.tier);
    sql += exclusion() + ")";
    return sql;
  };
  const parts: string[] = [];
  parts.push(`${ownerClause("COUNT(*)")}+?<=?`);
  args.push(incomingCount, policy.maxChunks);
  parts.push(
    `${ownerClause("COALESCE(SUM(length(c.content)),0)")}+?<=?`,
  );
  args.push(incomingChars, policy.maxChunkChars);
  parts.push(`${globalClause("COUNT(*)")}+?<=?`);
  args.push(incomingCount, policy.maxGlobalChunks);
  parts.push(
    `${globalClause("COALESCE(SUM(length(c.content)),0)")}+?<=?`,
  );
  args.push(incomingChars, policy.maxGlobalChunkChars);
  return { sql: parts.join(" AND "), args };
}

function guestChunksInsert(
  tier: "guest" | "tutor-account",
  attachmentId: string,
  rows: {
    id: string;
    ordinal: number;
    content: string;
    locator: string;
  }[],
  quota: QuotaSql,
) {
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
  const incoming = db()
    .prepare(
      `INSERT INTO chat_attachment_chunks(id,attachment_id,ordinal,content,locator)
       SELECT id,attachment_id,ordinal,content,locator FROM (${rowSql}) AS incoming
       WHERE ${quota.sql}
       ON CONFLICT(attachment_id,ordinal) DO UPDATE SET content=excluded.content,locator=excluded.locator`,
    )
    .bind(...rowArgs, ...quota.args);
  return db().batch([guestQuotaLock(quotaLockScopeForTier(tier)), incoming]);
}

export async function saveExtractedPages(
  thread: string,
  user: string,
  id: string,
  pages: ExtractPage[],
  offset: number,
  done: boolean,
  tier: ChatQuotaTier = "private-chat",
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
  const policy = quotaPolicyForTier(tier);
  if (
    policy &&
    (offset > policy.maxExtractOffset ||
      pages.length > policy.maxExtractPages ||
      offset + pages.length > policy.maxAttachmentChunks)
  )
    throw new FinalsError(
      tier === "guest"
        ? "Guest document extraction limit exceeded. Sign in to upload larger documents."
        : "This document exceeds the Tutor Chat extraction limit. Upload a shorter file or delete old files to free space.",
      tier === "guest" ? 403 : 413,
    );
  const row = await db()
    .prepare(
      "SELECT id FROM chat_attachments WHERE id = ? AND thread_id = ? AND user_id = ? AND status != 'uploading'",
    )
    .bind(id, thread, user)
    .first();
  if (!row) throw new FinalsError("File not found.", 404);
  await beforeWrite?.();
  if (policy && pages.length) {
    const rows = pages.map((page, i) => ({
      id: crypto.randomUUID(),
      ordinal: offset + i,
      content: page.content,
      locator: JSON.stringify(page.locator ?? {}),
    }));
    const chars = pages.reduce((total, page) => total + page.content.length, 0);
    const quota = chunkQuotaSql(
      policy.tier,
      user,
      {
        attachmentId: id,
        start: offset,
        end: offset + pages.length,
      },
      pages.length,
      chars,
    );
    const result = await guestChunksInsert(policy.tier, id, rows, quota);
    if (Number(result[1]?.meta.changes ?? 0) !== pages.length)
      throw new FinalsError(
        tier === "guest"
          ? "Guest document extraction limit reached. Delete an existing file or sign in for more space."
          : "Tutor Chat document storage limit reached. Delete old threads or files to free space.",
        429,
      );
  } else if (!policy) {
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
  quotaScope?: {
    owner: string;
    tier: "guest" | "tutor-account";
    skipStatusUpdate?: boolean;
  },
) {
  if (!/\.(txt|md|csv)$/i.test(name)) {
    if (!quotaScope?.skipStatusUpdate) {
      await db()
        .prepare("UPDATE chat_attachments SET status='uploaded' WHERE id=?")
        .bind(id)
        .run();
    }
    return "uploaded";
  }
  const object = await bucket().get(key, {
    range: { offset: 0, length: 1_000_000 },
  });
  if (!object) throw new FinalsError("File not found.", 404);
  const text = (await object.text()).slice(0, 1000000);
  const chunks: string[] = text.match(/[\s\S]{1,4000}/g) ?? [];
  if (quotaScope) {
    const policy = quotaPolicyForTier(quotaScope.tier)!;
    if (chunks.length > policy.maxAttachmentChunks)
      throw new FinalsError(
        quotaScope.tier === "guest"
          ? "Guest document extraction limit reached. Delete an existing file or sign in for more space."
          : "This document exceeds the Tutor Chat extraction limit. Upload a shorter file or delete old files to free space.",
        quotaScope.tier === "guest" ? 429 : 413,
      );
    if (chunks.length) {
      const rows = chunks.map((content, ordinal) => ({
        id: crypto.randomUUID(),
        ordinal,
        content,
        locator: JSON.stringify({ section: `Section ${ordinal + 1}` }),
      }));
      const chars = chunks.reduce((total, content) => total + content.length, 0);
      const quota = chunkQuotaSql(
        quotaScope.tier,
        quotaScope.owner,
        { attachmentId: id },
        chunks.length,
        chars,
      );
      const result = await guestChunksInsert(quotaScope.tier, id, rows, quota);
      if (Number(result[1]?.meta.changes ?? 0) !== chunks.length)
        throw new FinalsError(
          quotaScope.tier === "guest"
            ? "Guest document extraction limit reached. Delete an existing file or sign in for more space."
            : "Tutor Chat document storage limit reached. Delete old threads or files to free space.",
          429,
        );
    }
    if (!quotaScope.skipStatusUpdate) {
      await db()
        .prepare("UPDATE chat_attachments SET status='ready' WHERE id=?")
        .bind(id)
        .run();
    }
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
