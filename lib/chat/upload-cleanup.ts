import { bucket, db } from "@/lib/finals/db";
import { logWarn } from "../observability/logger";
import {
  abortMultipartUploadIdempotent,
  isMissingMultipartUploadError,
} from "../r2-multipart-abort";
import { encodeUploadLeaseToken } from "./upload-lease";
import { settleCleanup } from "@/lib/worker-context";

export type CleanupBatchStatements = Parameters<
  ReturnType<typeof db>["batch"]
>[0];

export interface FailedMultipartUploadCleanupOptions {
  upload: Pick<R2MultipartUpload, "abort">;
  attachmentId: string;
  objectKey: string;
  sessionInserted: boolean;
  leaseToken?: string;
  abortFailedEvent: string;
  sessionCleanupFailedEvent: string;
}

export async function cleanupFailedMultipartUpload({
  upload,
  attachmentId,
  objectKey,
  sessionInserted,
  leaseToken,
  abortFailedEvent,
  sessionCleanupFailedEvent,
}: FailedMultipartUploadCleanupOptions) {
  let aborted = false;
  try {
    await upload.abort();
    aborted = true;
  } catch (abortError) {
    if (isMissingMultipartUploadError(abortError)) {
      aborted = true;
    } else {
      logWarn(abortFailedEvent, {
        attachmentId,
        objectKey,
        error:
          abortError instanceof Error ? abortError.message : String(abortError),
      });
    }
  }
  if (sessionInserted) {
    await settleCleanup(async () => {
      try {
        if (aborted) {
          await db()
            .prepare("DELETE FROM chat_upload_sessions WHERE attachment_id = ?")
            .bind(attachmentId)
            .run();
        } else {
          const deletingLeaseToken =
            leaseToken ?? encodeUploadLeaseToken(crypto.randomUUID(), objectKey);
          await db()
            .prepare(
              "UPDATE chat_upload_sessions SET state = 'deleting', lease_token = ?, lease_at = ? WHERE attachment_id = ?",
            )
            .bind(deletingLeaseToken, Date.now(), attachmentId)
            .run();
        }
      } catch (sessionError) {
        logWarn(sessionCleanupFailedEvent, {
          attachmentId,
          objectKey,
          aborted,
          error:
            sessionError instanceof Error
              ? sessionError.message
              : String(sessionError),
        });
      }
    });
  }
}

export interface PostBatchAttachmentCleanupOptions {
  attachmentId: string;
  objectKey: string;
  batchStatements: CleanupBatchStatements;
  leaseToken?: string;
  uploadId?: string;
  deleteLeasedSessionAfterBatch?: boolean;
  abortFailedEvent: string;
  r2DeleteFailedEvent: string;
}

export async function cleanupAttachmentAfterBatch({
  attachmentId,
  objectKey,
  batchStatements,
  leaseToken,
  uploadId,
  deleteLeasedSessionAfterBatch = false,
  abortFailedEvent,
  r2DeleteFailedEvent,
}: PostBatchAttachmentCleanupOptions) {
  let r2Keys: string[] = [];
  let deletedAttachment = false;
  try {
    const shards = await db()
      .prepare(
        "SELECT object_key FROM chat_vector_shards WHERE attachment_id = ?",
      )
      .bind(attachmentId)
      .all<{ object_key: string }>();
    r2Keys = [
      ...new Set(
        [objectKey, ...shards.results.map((shard) => shard.object_key)].filter(
          Boolean,
        ),
      ),
    ];
    const batchResults = await db().batch(batchStatements);
    deletedAttachment =
      Number(batchResults[batchResults.length - 1]?.meta.changes ?? 0) > 0;
  } catch (error) {
    if (leaseToken) {
      await settleCleanup(() =>
        db()
          .prepare(
            "UPDATE chat_upload_sessions SET state='open', lease_token=NULL, lease_at=NULL WHERE attachment_id=? AND lease_token=?",
          )
          .bind(attachmentId, leaseToken)
          .run(),
      );
    }
    throw error;
  }
  if (!deletedAttachment) {
    if (leaseToken) {
      await settleCleanup(() =>
        db()
          .prepare(
            "UPDATE chat_upload_sessions SET state='open', lease_token=NULL, lease_at=NULL WHERE attachment_id=? AND lease_token=?",
          )
          .bind(attachmentId, leaseToken)
          .run(),
      );
    }
    return;
  }
  if (deleteLeasedSessionAfterBatch && leaseToken) {
    if (uploadId) {
      try {
        await abortMultipartUploadIdempotent(bucket(), objectKey, uploadId);
        await settleCleanup(async () => {
          try {
            await db()
              .prepare(
                "DELETE FROM chat_upload_sessions WHERE attachment_id=? AND lease_token=?",
              )
              .bind(attachmentId, leaseToken)
              .run();
          } catch (error) {
            logWarn(abortFailedEvent, {
              attachmentId,
              objectKey,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        });
      } catch (error) {
        logWarn(abortFailedEvent, {
          attachmentId,
          objectKey,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    } else {
      await settleCleanup(() =>
        db()
          .prepare(
            "DELETE FROM chat_upload_sessions WHERE attachment_id=? AND lease_token=?",
          )
          .bind(attachmentId, leaseToken)
          .run(),
      );
    }
  }
  for (let i = 0; i < r2Keys.length; i += 1000) {
    const chunk = r2Keys.slice(i, i + 1000);
    try {
      await bucket().delete(chunk);
    } catch (error) {
      logWarn(r2DeleteFailedEvent, {
        attachmentId,
        count: chunk.length,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
