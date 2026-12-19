import { requireChat } from "@/lib/chat/access";
import { chatAction } from "@/lib/chat/actions";
import { errorResponse } from "@/lib/finals/db";

export const dynamic = "force-dynamic";

async function handle(
  request: Request,
  context: { params: Promise<{ path: string[] }> },
) {
  try {
    const { userId } = await requireChat(request);
    return await chatAction(request, (await context.params).path, userId);
  } catch (error) {
    return errorResponse(error);
  }
}

export const GET = handle;
export const POST = handle;
export const PATCH = handle;
export const DELETE = handle;
export const PUT = handle;
