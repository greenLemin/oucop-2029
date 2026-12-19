import { importTutorThreads } from "@/lib/chat/tutor";
import { errorResponse, json, requireApiUser } from "@/lib/finals/db";
import {
  guestQuotaId,
  readGuestSession,
  requireGuestSameOrigin,
} from "@/lib/finals/guest-ai";

export async function POST(request: Request) {
  try {
    requireGuestSameOrigin(request);
    const user = await requireApiUser(request);
    const session = await readGuestSession(request);
    if (!session) {
      return json({
        status: "missing_session" as const,
        threads: 0,
        skills: 0,
        imported: 0,
      });
    }
    const { threads, skills, imported } = await importTutorThreads(
      guestQuotaId(session),
      user.userId,
    );
    return json({
      status: imported > 0 ? ("imported" as const) : ("empty" as const),
      threads,
      skills,
      imported,
    });
  } catch (error) {
    return errorResponse(error);
  }
}
