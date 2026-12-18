import { importTutorThreads } from "@/lib/chat/tutor";
import { errorResponse, json, requireApiUser } from "@/lib/finals/db";
import { clearGuestSessionCookie, guestQuotaId, readExistingGuestSession, requireGuestSameOrigin } from "@/lib/finals/guest-ai";

export async function POST(request: Request) {
  try {
    requireGuestSameOrigin(request);
    const user = await requireApiUser(request);
    const session = await readExistingGuestSession(request);
    if (!session) return new Response(null, { status: 204 });
    const { transferred } = await importTutorThreads(guestQuotaId(session), user.userId);
    const response = json({ transferred });
    response.headers.set("Set-Cookie", clearGuestSessionCookie());
    return response;
  } catch (error) {
    return errorResponse(error);
  }
}
