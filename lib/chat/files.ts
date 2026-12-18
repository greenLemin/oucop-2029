import { bucket, db, FinalsError } from "@/lib/finals/db";

const MAX_FILE = 25 * 1024 * 1024;
const MAX_FILES = 50;
export const UPLOAD_LEASE_MS = 60 * 60 * 1000;

export function isNoSuchUploadError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as {
    name?: unknown;
    code?: unknown;
    status?: unknown;
    statusCode?: unknown;
    message?: unknown;
    cause?: unknown;
  };
  if (err.name === "NoSuchUpload" || err.code === "NoSuchUpload") return true;
  if (err.status === 404 || err.statusCode === 404) return true;
  if (typeof err.message === "string") {
    if (
      /NoSuchUpload|multipart upload does not exist|upload(?:\s+id)?\s+(?:not\s+found|does\s+not\s+exist)|already\s+aborted|\b10024\b|\b404\b/i.test(
        err.message,
      )
    ) {
      return true;
    }
  }
  if (err.cause && err.cause !== error) return isNoSuchUploadError(err.cause);
  return false;
}

export async function abortMultipartUpload(
  uploadOrKey: R2MultipartUpload | string,
  uploadId?: string,
) {
  try {
    const upload =
      typeof uploadOrKey === "string"
        ? bucket().resumeMultipartUpload(uploadOrKey, uploadId!)
        : uploadOrKey;
    await upload.abort();
  } catch (error) {
    if (!isNoSuchUploadError(error)) throw error;
  }
}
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
  if (/\.(png|jpe?g|webp|gif)$/i.test(name) && length > 8 * 1024 * 1024)
    throw new FinalsError("Images must be 8 MiB or smaller.", 413);
  if (!Number.isSafeInteger(length) || length <= 0 || length > MAX_FILE)
    throw new FinalsError("Files must be between 1 byte and 25 MiB.", 413);
  const id = crypto.randomUUID(),
    key = `private-chat/${crypto.randomUUID()}/${id}`;
  const created = Date.now();
  const reservation = await db()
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
  if (!reservation.meta.changes)
    throw new FinalsError("A chat can have up to 50 files.", 400);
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
        try {
          await abortMultipartUpload(upload);
        } catch (abortError) {
          console.error("chat_upload_abort_error", abortError);
        }
        throw error;
      } finally {
        reader.releaseLock();
      }
    }
    const status = await indexTextAttachment(id, key, name);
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
    try {
      await bucket().delete(key);
    } catch (deleteError) {
      console.error("chat_upload_cleanup_error", deleteError);
    }
    await db()
      .prepare("DELETE FROM chat_attachments WHERE id = ? AND user_id = ?")
      .bind(id, user)
      .run();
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
  const now = Date.now();
  if (
    !upload &&
    row.status === "uploading" &&
    row.created_at >= now - UPLOAD_LEASE_MS
  ) {
    throw new FinalsError("Upload operation is in progress.", 409);
  }
  if (upload) {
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
      await abortMultipartUpload(row.object_key, upload.upload_id);
    const shards = await db()
      .prepare(
        "SELECT object_key FROM chat_vector_shards WHERE attachment_id = ?",
      )
      .bind(id)
      .all<{ object_key: string }>();
    const keys = [
      ...shards.results.map(({ object_key }) => object_key),
      row.object_key,
    ];
    for (let i = 0; i < keys.length; i += 1000)
      await bucket().delete(keys.slice(i, i + 1000));
    await db().batch([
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
    ]);
  } catch (error) {
    if (upload) {
      const restoreState =
        upload.state === "complete" || row.status !== "uploading"
          ? "complete"
          : "open";
      await db()
        .prepare(
          "UPDATE chat_upload_sessions SET state=?, lease_token=NULL, lease_at=NULL WHERE attachment_id=? AND lease_token=?",
        )
        .bind(restoreState, id, token)
        .run();
    }
    throw error;
  }
}

export type ExtractPage = {
  content: string;
  locator?: { page?: number; slide?: number; section?: string };
};
export async function saveExtractedPages(
  thread: string,
  user: string,
  id: string,
  pages: ExtractPage[],
  offset: number,
  done: boolean,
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
  const row = await db()
    .prepare(
      "SELECT id FROM chat_attachments WHERE id = ? AND thread_id = ? AND user_id = ? AND status != 'uploading'",
    )
    .bind(id, thread, user)
    .first();
  if (!row) throw new FinalsError("File not found.", 404);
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
}

export async function indexTextAttachment(
  id: string,
  key: string,
  name: string,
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
  const chunks = text.match(/[\s\S]{1,4000}/g) ?? [];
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
