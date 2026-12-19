import { importGuestDrillRecords } from "@/lib/finals/guest-drill-import";
import {
  errorResponse,
  FinalsError,
  json,
  requireApiUser,
} from "@/lib/finals/db";

export const dynamic = "force-dynamic";
const maxBytes = 512 * 1024;

async function boundedJson(request: Request) {
  if (
    !request.headers
      .get("Content-Type")
      ?.toLowerCase()
      .startsWith("application/json") ||
    !request.body
  )
    throw new FinalsError("This action needs a JSON request.", 415);
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let body = "";
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new FinalsError(
          "This guest drill batch is too large to import.",
          413,
        );
      }
      body += decoder.decode(value, { stream: true });
    }
    try {
      return JSON.parse(body + decoder.decode()) as unknown;
    } catch {
      throw new FinalsError("This guest drill import is invalid.");
    }
  } finally {
    reader.releaseLock();
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireApiUser(request);
    const value = await boundedJson(request);
    return json(await importGuestDrillRecords(user.userId, value));
  } catch (error) {
    return errorResponse(error);
  }
}
