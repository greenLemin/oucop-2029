import { requireChat } from "@/lib/chat/access";
import { completeMultipart } from "@/lib/chat/multipart";
import { errorResponse, json } from "@/lib/finals/db";
export async function POST(
  request: Request,
  context: { params: Promise<{ thread: string; id: string }> },
) {
  try {
    const user = await requireChat(request);
    const { thread, id } = await context.params;
    return json({
      attachment: await completeMultipart(thread, user.userId, id),
    });
  } catch (e) {
    return errorResponse(e);
  }
}
