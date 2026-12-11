import { requireChat } from "@/lib/chat/access";
import { startMultipart } from "@/lib/chat/multipart";
import { errorResponse, FinalsError, json } from "@/lib/finals/db";
export async function POST(
  request: Request,
  context: { params: Promise<{ thread: string }> },
) {
  try {
    const user = await requireChat(request);
    if (Number(request.headers.get("content-length")) > 4096)
      throw new FinalsError("Invalid request.", 413);
    const input = (await request.json()) as Parameters<
      typeof startMultipart
    >[2];
    return json(
      await startMultipart((await context.params).thread, user.userId, input),
    );
  } catch (e) {
    return errorResponse(e);
  }
}
