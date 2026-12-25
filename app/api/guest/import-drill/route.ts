import { importGuestDrillRecords } from "@/lib/finals/guest-drill-import";
import { errorResponse, json, requireApiUser } from "@/lib/finals/db";
import { readBoundedJson } from "@/lib/finals/request-body";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    const user = await requireApiUser(request);
    const value = await readBoundedJson(request, {
      maxBytes: 512 * 1024,
      tooLargeMessage: "This guest drill batch is too large to import.",
      invalidMessage: "This guest drill import is invalid.",
    });
    return json(await importGuestDrillRecords(user.userId, value));
  } catch (error) {
    return errorResponse(error);
  }
}
