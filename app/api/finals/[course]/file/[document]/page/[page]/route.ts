import { database } from "@/db";
import { findCourse, findDocument } from "@/lib/finals/catalog";
import { errorResponse, FinalsError } from "@/lib/finals/db";
import { sanitizeDisplaySnippet } from "@/lib/finals/text";

export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  context: { params: Promise<{ course: string; document: string; page: string }> },
) {
  try {
    const { course, document, page } = await context.params;
    const catalog = findCourse(course);
    const resource = catalog && findDocument(catalog.data, document);
    if (!catalog || !resource) {
      throw new FinalsError("This course file is unavailable.", 404);
    }

    const pageNumber = Number(page);
    if (
      !Number.isInteger(pageNumber) ||
      pageNumber < 1 ||
      (resource.pages > 0 && pageNumber > resource.pages)
    ) {
      throw new FinalsError("This page is unavailable.", 404);
    }

    let rawText = "";
    try {
      const { data } = await database()
        .from("pages")
        .select("body")
        .eq("course", course)
        .eq("document_id", resource.id)
        .eq("page", pageNumber)
        .maybeSingle();
      if (typeof data?.body === "string" && data.body.trim()) {
        rawText = data.body;
      }
    } catch {
      // Fall back to bundled catalog pages when database credentials or table are unavailable.
    }

    if (!rawText) {
      const bundled = catalog.data.pages.find(
        (entry) => entry.documentId === resource.id && entry.page === pageNumber,
      );
      rawText = bundled?.text ?? "";
    }

    return Response.json(
      {
        course,
        documentId: resource.id,
        title: resource.title,
        kind: resource.kind,
        page: pageNumber,
        pages: resource.pages,
        text: sanitizeDisplaySnippet(rawText),
      },
      {
        headers: {
          "Cache-Control": "private, max-age=300",
          "X-Content-Type-Options": "nosniff",
        },
      },
    );
  } catch (error) {
    return errorResponse(error);
  }
}
