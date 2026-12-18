import { allQuestions, findCourse, findDocument } from "@/lib/finals/catalog";
import { errorResponse, FinalsError, isFinalsError } from "@/lib/finals/db";
import { headPdf, servePdf } from "@/lib/finals/files";

export const dynamic = "force-dynamic";

function acceptsHtml(acceptHeader: string | null) {
  if (!acceptHeader) return false;
  let htmlQ = 0;
  let jsonQ = 0;
  for (const rawPart of acceptHeader.split(",")) {
    const [rawType, ...params] = rawPart.trim().toLowerCase().split(";");
    const type = rawType.trim();
    if (!type) continue;
    let q = 1;
    for (const param of params) {
      const [key, value] = param.trim().split("=");
      if (key === "q" && value !== undefined) {
        const parsed = Number.parseFloat(value);
        if (!Number.isNaN(parsed)) q = parsed;
      }
    }
    if (q <= 0) continue;
    if (type === "text/html" || type === "application/xhtml+xml") {
      htmlQ = Math.max(htmlQ, q);
    } else if (type === "application/json") {
      jsonQ = Math.max(jsonQ, q);
    }
  }
  return htmlQ > 0 && htmlQ >= jsonQ;
}

function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function htmlNotFoundResponse(options: {
  course?: string;
  courseTitle?: string;
  documentTitle?: string;
  message: string;
}) {
  const heading = options.documentTitle ?? options.courseTitle ?? "PDF unavailable";
  const eyebrow = options.courseTitle ?? "OUCOP 2029";
  const recoveryHref = options.course
    ? `/courses/${encodeURIComponent(options.course)}?view=materials`
    : "/";
  const recoveryLabel = options.course ? "Back to course materials" : "All courses";
  const pageTitle = `${heading} · OUCOP 2029`;

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(pageTitle)}</title>
  <style>
    :root {
      color-scheme: light dark;
      --paper: light-dark(#F8F9F7, #141517);
      --surface: light-dark(#FFFFFF, #1D1E21);
      --ink: light-dark(#1C302F, #F1F2F5);
      --muted: light-dark(#596664, #B2B6C0);
      --line: light-dark(#DFE5E1, #33353B);
      --accent-fill: light-dark(#235B56, #506591);
      --accent-fill-hover: light-dark(#174844, #5A709C);
      --on-accent: #FFFFFF;
      --focus: light-dark(#235B56, #8CA9E2);
    }
    *, *::before, *::after { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: clamp(1rem, 4vw, 2rem);
      background: var(--paper);
      color: var(--ink);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      line-height: 1.5;
    }
    main {
      width: 100%;
      max-width: 34rem;
      background: var(--surface);
      border: 1px solid var(--line);
      border-radius: 14px;
      padding: clamp(1.25rem, 3vw, 2rem);
      box-shadow: 0 2px 5px rgb(23 49 40 / 3%);
    }
    .eyebrow {
      margin: 0 0 0.5rem;
      font-size: 0.8125rem;
      font-weight: 600;
      letter-spacing: 0.02em;
      color: var(--muted);
    }
    h1 {
      margin: 0;
      font-size: 1.375rem;
      line-height: 1.3;
      font-weight: 650;
    }
    p.message {
      margin: 0.75rem 0 0;
      color: var(--muted);
      font-size: 0.96875rem;
    }
    .actions {
      margin-top: 1.5rem;
      display: flex;
      flex-wrap: wrap;
      gap: 0.75rem;
      align-items: center;
    }
    a.button {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 0.625rem 1rem;
      border-radius: 8px;
      background: var(--accent-fill);
      color: var(--on-accent);
      text-decoration: none;
      font-size: 0.9375rem;
      font-weight: 600;
    }
    a.button:hover {
      background: var(--accent-fill-hover);
    }
    a.secondary {
      color: var(--muted);
      text-decoration: underline;
      text-underline-offset: 0.2em;
      font-size: 0.9375rem;
      padding: 0.375rem 0.25rem;
    }
    a:focus-visible {
      outline: 2px solid var(--focus);
      outline-offset: 2px;
    }
  </style>
</head>
<body>
  <main>
    <p class="eyebrow">${escapeHtml(eyebrow)}</p>
    <h1>${escapeHtml(heading)}</h1>
    <p class="message">${escapeHtml(options.message)}</p>
    <div class="actions">
      <a class="button" href="${escapeHtml(recoveryHref)}">${escapeHtml(recoveryLabel)}</a>${
        options.course ? '\n      <a class="secondary" href="/">All courses</a>' : ""
      }
    </div>
  </main>
</body>
</html>`;

  return new Response(html, {
    status: 404,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "private, no-store",
      Vary: "Accept",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function HEAD(request: Request, context: { params: Promise<{ course: string; document: string }> }) {
  try {
    const { course, document } = await context.params;
    const catalog = findCourse(course);
    const resource = catalog && findDocument(catalog.data, document);
    if (!catalog || !resource) throw new FinalsError("This course file is unavailable.", 404);
    const search = new URL(request.url).searchParams;
    return await headPdf(course, resource, search.get("download") === "1", request.headers.get("if-none-match"));
  } catch (error) {
    if (isFinalsError(error)) {
      const headers = new Headers({ "Cache-Control": "private, no-store", ...error.headers });
      return new Response(null, { status: error.status, headers });
    }
    console.error("finals_request_error", { name: error instanceof Error ? error.name : "Unknown" });
    return new Response(null, { status: 503, headers: { "Cache-Control": "private, no-store" } });
  }
}

export async function GET(request: Request, context: { params: Promise<{ course: string; document: string }> }) {
  let matchedCourse: string | undefined;
  let courseTitle: string | undefined;
  let documentTitle: string | undefined;
  try {
    const { course, document } = await context.params;
    const catalog = findCourse(course);
    if (catalog) {
      matchedCourse = course;
      courseTitle = catalog.title;
    }
    const resource = catalog && findDocument(catalog.data, document);
    if (resource) {
      documentTitle = resource.title;
    }
    if (!catalog || !resource) throw new FinalsError("This course file is unavailable.", 404);
    const search = new URL(request.url).searchParams;
    const figureId = search.get("figure");
    if (figureId) {
      const figure = allQuestions(catalog.data).flatMap((question) => question.figures ?? [])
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
    return await servePdf(
      course,
      resource,
      search.get("download") === "1",
      request.headers.get("range"),
      request.headers.get("if-none-match"),
    );
  } catch (error) {
    if (isFinalsError(error) && error.status === 404) {
      if (acceptsHtml(request.headers.get("accept"))) {
        return htmlNotFoundResponse({
          course: matchedCourse,
          courseTitle,
          documentTitle,
          message: error.message,
        });
      }
      const response = errorResponse(error);
      response.headers.set("Vary", "Accept");
      return response;
    }
    return errorResponse(error);
  }
}
