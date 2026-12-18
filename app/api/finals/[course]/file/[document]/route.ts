import { findCourse, findDocument, loadAllQuestions } from "@/lib/finals/catalog";
import { errorResponse, FinalsError } from "@/lib/finals/db";
import { servePdf } from "@/lib/finals/files";

export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ course: string; document: string }> }) {
  try {
    const { course, document } = await context.params;
    const catalog = findCourse(course);
    const resource = catalog && findDocument(catalog.data, document);
    if (!catalog || !resource) throw new FinalsError("This course file is unavailable.", 404);
    const search = new URL(request.url).searchParams;
    const figureId = search.get("figure");
    if (figureId) {
      const figure = (await loadAllQuestions(course, catalog.data)).flatMap((question) => question.figures ?? [])
        .find((item) => item.id === figureId && item.documentId === document);
      if (figure?.image && /^\/finals\/figures\/[a-z0-9-]+\.webp$/.test(figure.image)) {
        return new Response(null, {
          status: 307,
          headers: {
            Location: figure.image,
            "Cache-Control": "private, max-age=3600",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }
      const image = /^data:(image\/(?:png|webp|jpeg));base64,([A-Za-z0-9+/=]+)$/.exec(figure?.image ?? "");
      if (!image) throw new FinalsError("This exam figure is unavailable.", 404);
      return new Response(Uint8Array.from(atob(image[2]), (character) => character.charCodeAt(0)), {
        headers: { "Content-Type": image[1], "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff" },
      });
    }
    return await servePdf(course, resource, search.get("download") === "1",request.headers.get("range"));
  } catch (error) {
    return errorResponse(error);
  }
}
