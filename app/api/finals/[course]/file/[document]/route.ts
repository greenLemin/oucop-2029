import { courseExamVersions, findCourse, findDocument, loadAllQuestions, loadCourseExam } from "@/lib/finals/catalog";
import { errorResponse, FinalsError } from "@/lib/finals/db";
import { servePdf } from "@/lib/finals/files";
import { examDocumentId } from "@/lib/finals/premade";
import type { Question } from "@/lib/finals/types";

export const dynamic = "force-dynamic";

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function htmlNotFoundResponse(course: string | undefined, title: string | undefined, message: string) {
  const safeTitle = escapeHtml(title || "Course PDF unavailable");
  const safeMessage = escapeHtml(message);
  const backHref = course ? `/courses/${encodeURIComponent(course)}?view=materials` : "/";
  const backLabel = course ? "Back to course materials" : "Back to courses";
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeTitle} · P2 Finals</title>
  <style>
    :root { color-scheme: light dark; }
    body {
      margin: 0;
      min-height: 100dvh;
      display: grid;
      place-items: center;
      padding: 1.5rem;
      background: light-dark(#F8F9F7, #141517);
      color: light-dark(#1C302F, #F1F2F5);
      font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    main {
      width: 100%;
      max-width: 30rem;
      padding: 1.75rem;
      border-radius: 14px;
      border: 1px solid light-dark(#DFE5E1, #33353B);
      background: light-dark(#FFFFFF, #1D1E21);
      box-shadow: 0 2px 5px rgb(23 49 40 / 4%);
    }
    h1 { margin: 0 0 .5rem; font-size: 1.15rem; font-weight: 600; }
    p { margin: 0 0 1.25rem; color: light-dark(#596664, #B2B6C0); font-size: .94rem; line-height: 1.55; }
    a {
      display: inline-flex;
      align-items: center;
      min-height: 44px;
      padding: 0 1rem;
      border-radius: 10px;
      background: light-dark(#235B56, #506591);
      color: #FFFFFF;
      font-size: .9rem;
      font-weight: 600;
      text-decoration: none;
    }
    a:hover { background: light-dark(#174844, #5A709C); }
  </style>
</head>
<body>
  <main>
    <h1>${safeTitle}</h1>
    <p>${safeMessage} Indexed lecture text is still available inside the course materials viewer.</p>
    <a href="${backHref}">${backLabel}</a>
  </main>
</body>
</html>`;
  return new Response(html, {
    status: 404,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function GET(request: Request, context: { params: Promise<{ course: string; document: string }> }) {
  let courseSlug: string | undefined;
  let resourceTitle: string | undefined;
  try {
    const { course, document } = await context.params;
    courseSlug = course;
    const catalog = findCourse(course);
    const resource = catalog && findDocument(catalog.data, document);
    resourceTitle = resource?.title;
    if (!catalog || !resource) throw new FinalsError("This course file is unavailable.", 404);
    const search = new URL(request.url).searchParams;
    const figureId = search.get("figure");
    if (figureId) {
      const findFigure = (questions: Question[]) =>
        questions
          .flatMap((question) => question.figures ?? [])
          .find((item) => item.id === figureId && item.documentId === document);
      const examVersion = courseExamVersions(catalog.data).find(
        (version) => examDocumentId(version) === document || examDocumentId(version, true) === document,
      );
      let figure = examVersion
        ? findFigure((await loadCourseExam(course, examVersion, catalog.data)) ?? [])
        : undefined;
      if (!figure) {
        figure = findFigure(await loadAllQuestions(course, catalog.data));
      }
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
    return await servePdf(
      course,
      resource,
      search.get("download") === "1",
      request.headers.get("range"),
      request.headers.get("if-none-match"),
    );
  } catch (error) {
    if (
      error instanceof FinalsError &&
      error.status === 404 &&
      (request.headers.get("accept") ?? "").toLowerCase().includes("text/html")
    ) {
      return htmlNotFoundResponse(courseSlug, resourceTitle, error.message);
    }
    return errorResponse(error);
  }
}
