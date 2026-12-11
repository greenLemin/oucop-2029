import { requireChat } from "@/lib/chat/access";
import { listAttachments, uploadAttachment } from "@/lib/chat/files";
import { errorResponse, json } from "@/lib/finals/db";
type Context = { params: Promise<{ thread: string }> };
export async function GET(request: Request, context: Context) {
  try {
    const user = await requireChat(request);
    return json({
      attachments: await listAttachments(
        (await context.params).thread,
        user.userId,
      ),
    });
  } catch (error) {
    return errorResponse(error);
  }
}
export async function POST(request: Request, context: Context) {
  try {
    const user = await requireChat(request);
    return json(
      {
        attachment: await uploadAttachment(
          request,
          (await context.params).thread,
          user.userId,
        ),
      },
      201,
    );
  } catch (error) {
    return errorResponse(error);
  }
}
