import { requireChat } from "@/lib/chat/access";
import { chatAction } from "@/lib/chat/actions";
import { errorResponse } from "@/lib/finals/db";
import { withOrCreateSubrequestBudget } from "@/lib/subrequest-budget";

export const dynamic = "force-dynamic";

function handle(request: Request, context: { params: Promise<{ path: string[] }> }) {
  return withOrCreateSubrequestBudget(async () => {
    try {
      const { userId } = await requireChat(request);
      return await chatAction(request, (await context.params).path, userId);
    } catch (error) {
      return errorResponse(error);
    }
  });
}

export const GET = handle;
export const POST = handle;
export const PATCH = handle;
export const DELETE = handle;
export const PUT = handle;
