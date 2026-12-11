import { requireChat } from "@/lib/chat/access";
import { readAttachment, deleteAttachment } from "@/lib/chat/files";
import { errorResponse } from "@/lib/finals/db";
type Context = { params: Promise<{ thread: string; id: string }> };
export async function GET(request: Request, context: Context) {
  try {
    const user = await requireChat(request);
    const { thread, id } = await context.params;
    return await readAttachment(request, thread, user.userId, id);
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(request: Request, context: Context) {
  try {
    const user = await requireChat(request);
    const { thread, id } = await context.params;
    await deleteAttachment(thread, user.userId, id);
    return new Response(null, { status: 204 });
  } catch (error) {
    return errorResponse(error);
  }
}
