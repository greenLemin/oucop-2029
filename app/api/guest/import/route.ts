import { importGuestRecords } from "@/lib/finals/guest-import";
import { importGuestTutorChats } from "@/lib/finals/guest-chat-import";
import {
  errorResponse,
  FinalsError,
  json,
  requireApiUser,
} from "@/lib/finals/db";
import { readBoundedJson } from "@/lib/finals/request-body";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    const user = await requireApiUser(request);
    const value = await readBoundedJson(request, {
      maxBytes: 512_000,
      tooLargeMessage: "This guest import is too large.",
      invalidMessage: "This guest import is invalid.",
    });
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
