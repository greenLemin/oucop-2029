"use client";

import { useEffect, useState } from "react";
import { ArrowLeft, Download, FileText } from "lucide-react";
import { AppearanceControl } from "@/components/finals/Appearance";

type SourcePayload = {
  file: { name: string; mimeType: string };
  part: { content: string; locator: string | null } | null;
};

type ViewerState =
  | { status: "loading" }
  | { status: "not-found" }
  | { status: "error" }
  | { status: "ready"; data: SourcePayload };

function formatLocatorLabel(rawLocator: string | null | undefined): string {
  let locator: { page?: number; slide?: number; section?: string } = {};
  try {
    locator = JSON.parse(rawLocator || "{}");
  } catch {
    /* Older chunks may not have a locator. */
  }
  return locator.page
    ? `Page ${locator.page}`
    : locator.slide
      ? `Slide ${locator.slide}`
      : locator.section || "Source excerpt";
}

function formatVideoTime(t?: string): string {
  const seconds = Number(t);
  return t && Number.isFinite(seconds) && seconds >= 0 && seconds <= 600
    ? `#t=${seconds}`
    : "";
}

export function GuestSourceViewer({
  course,
  courseTitle,
  backHref,
  backLabel,
  thread,
  id,
  chunk,
  t,
}: {
  course: string;
  courseTitle: string;
  backHref: string;
  backLabel: string;
  thread: string;
  id: string;
  chunk?: string;
  t?: string;
}) {
  const [state, setState] = useState<ViewerState>({ status: "loading" });

  const src = `/api/finals/${encodeURIComponent(course)}/tutor-chat/threads/${encodeURIComponent(thread)}/attachments/${encodeURIComponent(id)}`;
  const sourceUrl = `${src}/source${chunk ? `?chunk=${encodeURIComponent(chunk)}` : ""}`;

  useEffect(() => {
    const controller = new AbortController();
    fetch(sourceUrl, {
      method: "GET",
      credentials: "same-origin",
      signal: controller.signal,
    })
      .then(async (response) => {
        if (response.status === 404) {
          setState({ status: "not-found" });
          return;
        }
        if (!response.ok) {
          setState({ status: "error" });
          return;
        }
        const data = (await response.json()) as SourcePayload;
        if (!data?.file?.name) {
          setState({ status: "not-found" });
          return;
        }
        document.title = data.file.name;
        setState({ status: "ready", data });
      })
      .catch((error) => {
        if (controller.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
          return;
        }
        setState({ status: "error" });
      });
    return () => controller.abort();
  }, [sourceUrl]);

  const time = formatVideoTime(t);

  return (
    <main className="source-viewer" id="main-content">
      <div className="source-viewer-topbar">
        <a href={backHref} className="back-link">
          <ArrowLeft size={15} aria-hidden="true" />
          {backLabel}
        </a>
        <AppearanceControl />
      </div>

      {state.status === "loading" && (
        <section className="source-viewer-card" role="status" aria-live="polite">
          <p className="muted">Loading source excerpt…</p>
        </section>
      )}

      {state.status === "not-found" && (
        <section className="source-viewer-card" role="status">
          <span className="meta-pill">404</span>
          <h1 style={{ marginTop: ".5rem" }}>Source unavailable</h1>
          <p className="muted" style={{ marginTop: ".6rem" }}>
            This Tutor Chat source could not be found in your current guest session. Open it from the
            browser where you started the conversation, or return to {courseTitle} Tutor.
          </p>
          <div className="button-row" style={{ marginTop: "1.25rem" }}>
            <a href={backHref} className="button primary small">
              {backLabel}
            </a>
          </div>
        </section>
      )}

      {state.status === "error" && (
        <section className="source-viewer-card" role="alert">
          <p className="notice">
            Could not load this Tutor Chat source right now. You can refresh to try again or return to{" "}
            {courseTitle} Tutor.
          </p>
        </section>
      )}

      {state.status === "ready" && (
        <>
          <header className="source-viewer-header">
            <div style={{ minWidth: 0, flex: 1 }}>
              <span className="meta-pill">Tutor source</span>
              <h1>{state.data.file.name}</h1>
            </div>
            <a href={`${src}?download=1`} className="button secondary small">
              <Download size={15} aria-hidden="true" />
              Download original
            </a>
          </header>

          {/\.(mp4|mov|webm)$/i.test(state.data.file.name) && (
            <video className="source-viewer-video" controls src={`${src}${time}`} />
          )}

          {state.data.part && (
            <section className="source-viewer-card" aria-labelledby="source-locator">
              <div className="source-viewer-card-head">
                <span className="source-viewer-badge" id="source-locator">
                  <FileText size={14} aria-hidden="true" />
                  {formatLocatorLabel(state.data.part.locator)}
                </span>
              </div>
              <pre className="source-viewer-excerpt">{state.data.part.content}</pre>
            </section>
          )}

          {!state.data.part && !/\.(mp4|mov|webm)$/i.test(state.data.file.name) && (
            <div className="source-viewer-card">
              <p className="muted">Download the original file above to view its full contents.</p>
            </div>
          )}
        </>
      )}
    </main>
  );
}
