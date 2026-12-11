import { requireChat } from "@/lib/chat/access";
import { uploadPart } from "@/lib/chat/multipart";
import { errorResponse, json } from "@/lib/finals/db";
export async function PUT(
  request: Request,
  context: {
    params: Promise<{ thread: string; id: string; partNumber: string }>;
  },
) {
  try {
    const user = await requireChat(request);
    const { thread, id, partNumber } = await context.params;
    return json({
      part: await uploadPart(
        request,
        thread,
        user.userId,
        id,
        Number(partNumber),
      ),
    });
  } catch (e) {
    return errorResponse(e);
  }
}
