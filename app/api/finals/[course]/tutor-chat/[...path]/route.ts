import { getApiAccount } from "@/app/account";
import { chatAction } from "@/lib/chat/actions";
import { expectsSignedInChat } from "@/lib/chat/auth";
import { tutorOwner } from "@/lib/chat/tutor";
import { findActiveCourse } from "@/lib/finals/catalog";
import { errorResponse, FinalsError } from "@/lib/finals/db";
import { guestQuotaId, guestSession, requireGuestSameOrigin } from "@/lib/finals/guest-ai";

export const dynamic = "force-dynamic";

async function handle(request: Request, context: { params: Promise<{ course: string; path: string[] }> }) {
  try {
    requireGuestSameOrigin(request);
    const { course, path } = await context.params;
    const catalog = findActiveCourse(course);
    if (!catalog) throw new FinalsError("This course is unavailable.", 404);
    const account = await getApiAccount();
    if (!account && expectsSignedInChat(request)) {
      throw new FinalsError("Your session expired. Sign in to continue.", 401);
    }
    const session = account ? undefined : await guestSession(request);
    const scope = {
      course, title: catalog.title, guest: !account,
      tier: account ? ("tutor-account" as const) : ("guest" as const),
      user: account?.userId ?? guestQuotaId(session!),
    };
    const response = await chatAction(request, path, tutorOwner(scope), scope);
    // Parallel bootstrap reads must never replace each other's guest cookie.
    if (session?.setCookie && request.method === "POST" && path.length === 1 && response.ok)
      response.headers.set("Set-Cookie", session.setCookie);
    return response;
  } catch (error) {
    return errorResponse(error);
  }
}

export const GET = handle;
export const POST = handle;
export const PATCH = handle;
export const DELETE = handle;
export const PUT = handle;
