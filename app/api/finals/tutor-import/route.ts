import { importTutorThreads } from "@/lib/chat/tutor";
import { errorResponse, requireApiUser } from "@/lib/finals/db";
import { guestQuotaId, guestSession, requireGuestSameOrigin } from "@/lib/finals/guest-ai";

export async function POST(request: Request) {
  try {
    requireGuestSameOrigin(request);
    const user = await requireApiUser(request);
    const session = await guestSession(request);
    await importTutorThreads(guestQuotaId(session), user.userId);
    return new Response(null, { status: 204 });
  } catch (error) {
    return errorResponse(error);
  }
}
