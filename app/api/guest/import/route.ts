import {
  importGuestRecords,
  validateGuestImportBodySize,
} from "@/lib/finals/guest-import";
import { importGuestTutorChats } from "@/lib/finals/guest-chat-import";
import {
  errorResponse,
  FinalsError,
  json,
  requireApiUser,
} from "@/lib/finals/db";

export const dynamic = "force-dynamic";

async function boundedJson(request: Request) {
  if (
    !request.headers
      .get("Content-Type")
      ?.toLowerCase()
      .startsWith("application/json") ||
    !request.body
  ) {
    throw new FinalsError("This action needs a JSON request.", 415);
  }
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let body = "";
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      validateGuestImportBodySize(size);
      body += decoder.decode(value, { stream: true });
    }
    try {
      return JSON.parse(body + decoder.decode()) as unknown;
    } catch {
      throw new FinalsError("This guest import is invalid.");
    }
  } finally {
    reader.releaseLock();
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireApiUser(request);
    const value = await boundedJson(request);
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new FinalsError("This guest import is invalid.");
    const batch = value as Record<string, unknown>;
    if (
      batch.version !== 1 ||
      (batch.records === undefined && batch.chats === undefined) ||
      Object.keys(batch).some(
        (key) => !["version", "records", "chats"].includes(key),
      )
    )
      throw new FinalsError("This guest import is invalid.");
    const records =
      batch.records === undefined
        ? { acknowledgedIds: [] as string[] }
        : await importGuestRecords(user.userId, {
            version: batch.version,
            records: batch.records,
          });
    const chats =
      batch.chats === undefined
        ? { acknowledgedIds: [] as string[] }
        : await importGuestTutorChats(user.userId, batch.chats);
    return json({
      acknowledgedIds: records.acknowledgedIds,
      acknowledgedChatIds: chats.acknowledgedIds,
    });
  } catch (error) {
    return errorResponse(error);
  }
}
