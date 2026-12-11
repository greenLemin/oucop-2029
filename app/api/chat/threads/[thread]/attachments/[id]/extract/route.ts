import { requireChat } from "@/lib/chat/access";
import { saveExtractedPages, type ExtractPage } from "@/lib/chat/files";
import { errorResponse, FinalsError, json } from "@/lib/finals/db";
type Context = { params: Promise<{ thread: string; id: string }> };
export async function POST(request: Request, context: Context) {
  try {
    const user = await requireChat(request);
    if (!request.body) throw new FinalsError("Extracted pages are required.");
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 2_100_000) {
          await reader.cancel();
          throw new FinalsError("Extracted text is too large.", 413);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(size);
    let cursor = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, cursor);
      cursor += chunk.length;
    }
    let body: { pages?: ExtractPage[]; offset?: number; done?: boolean };
    try {
      body = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new FinalsError("Invalid extracted pages.");
    }
    if (
      !Array.isArray(body.pages) ||
      typeof (body.offset ?? 0) !== "number" ||
      (body.done !== undefined && typeof body.done !== "boolean")
    )
      throw new FinalsError("Invalid extracted pages.");
    const { thread, id } = await context.params;
    await saveExtractedPages(
      thread,
      user.userId,
      id,
      body.pages,
      body.offset ?? 0,
      body.done === true,
    );
    return json({ status: body.done ? "ready" : "processing" });
  } catch (error) {
    return errorResponse(error);
  }
}
