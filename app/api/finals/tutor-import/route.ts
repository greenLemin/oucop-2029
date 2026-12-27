import { importTutorThreads } from "@/lib/chat/tutor";
import { admitTutorAccountWrite } from "@/lib/finals/ai-admission";
import { errorResponse, json, requireApiUser } from "@/lib/finals/db";
import { guestQuotaId, readGuestSession } from "@/lib/finals/guest-ai";

export async function POST(request: Request) {
  try {
    const user = await requireApiUser(request);
    const session = await readGuestSession(request);
    if (!session) {
      return json({ status: "missing_session" as const, threads: 0, skills: 0, imported: 0 });
    }
    await admitTutorAccountWrite({
      user: user.userId,
      clientIp: request.headers.get("cf-connecting-ip") ?? undefined,
    });
    const { threads, skills, imported } = await importTutorThreads(guestQuotaId(session), user.userId);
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
