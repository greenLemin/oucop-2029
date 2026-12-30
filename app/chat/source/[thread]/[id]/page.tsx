import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ArrowLeft, Download, FileText } from "lucide-react";
import { getAccount } from "@/app/account";
import { AppearanceControl } from "@/components/finals/Appearance";
import { chatAllowed } from "@/lib/chat/access";
import { tutorOwner } from "@/lib/chat/tutor";
import { findCourse } from "@/lib/finals/catalog";
import { db } from "@/lib/finals/db";
import { courseLink } from "@/lib/finals/links";
import { logError } from "@/lib/observability/logger";
import { GuestSourceViewer } from "./GuestSourceViewer";

export const dynamic = "force-dynamic";
type Props = {
  params: Promise<{ thread: string; id: string }>;
  searchParams: Promise<{ chunk?: string; t?: string; course?: string }>;
};

export async function generateMetadata({ params, searchParams }: Props): Promise<Metadata> {
  const { thread, id } = await params;
  const { course } = await searchParams;
  const user = await getAccount();
  if (course) {
    const catalog = findCourse(course);
    if (!catalog) return { title: "Source" };
    if (!user) return { title: `${catalog.title} · Tutor Source` };
    const owner = tutorOwner({ course, user: user.userId, guest: false });
    const file = await db()
      .prepare(
        "SELECT a.name FROM chat_attachments a JOIN chat_threads t ON t.id = a.thread_id WHERE a.id = ? AND a.thread_id = ? AND a.user_id = ? AND t.owner_id = ?",
      )
      .bind(id, thread, owner, owner)
      .first<{ name: string }>()
      .catch(() => null);
    return { title: file?.name || `${catalog.title} · Tutor Source` };
  }
  if (!user || !chatAllowed(user)) return { title: "Private Source" };
  const file = await db()
    .prepare(
      "SELECT a.name FROM chat_attachments a JOIN chat_threads t ON t.id = a.thread_id WHERE a.id = ? AND a.thread_id = ? AND a.user_id = ? AND t.owner_id = ?",
    )
    .bind(id, thread, user.userId, user.userId)
    .first<{ name: string }>()
    .catch(() => null);
  return { title: file?.name || "Private Source" };
}

export default async function SourcePage({ params, searchParams }: Props) {
  const { thread, id } = await params;
  const { chunk, t, course } = await searchParams;
  const catalog = course ? findCourse(course) : undefined;
  if (course && !catalog) notFound();
  const user = await getAccount();

  const tutorView = catalog?.customOnly ? "ask" : "tutor";
  const backHref = course ? `${courseLink(course)}?view=${tutorView}` : "/chat";
  const backLabel = catalog ? `Back to ${catalog.title} Tutor` : "Back to Study Chat";
  const badgeLabel = catalog ? "Tutor source" : "Private source";
  const src = course
    ? `/api/finals/${encodeURIComponent(course)}/tutor-chat/threads/${encodeURIComponent(thread)}/attachments/${encodeURIComponent(id)}`
    : `/api/chat/threads/${encodeURIComponent(thread)}/attachments/${encodeURIComponent(id)}`;

  if (course && catalog && !user) {
    return (
      <GuestSourceViewer
        course={course}
        courseTitle={catalog.title}
        backHref={backHref}
        backLabel={backLabel}
        thread={thread}
        id={id}
        chunk={chunk}
        t={t}
      />
    );
  }

  if (!user || (!course && !chatAllowed(user))) notFound();
  const owner = course
    ? tutorOwner({ course, user: user.userId, guest: false })
    : user.userId;

  let file: { name: string; mime_type: string } | null = null;
  try {
    file = await db()
      .prepare(
        "SELECT a.name, a.mime_type FROM chat_attachments a JOIN chat_threads t ON t.id = a.thread_id WHERE a.id = ? AND a.thread_id = ? AND a.user_id = ? AND t.owner_id = ?",
      )
      .bind(id, thread, owner, owner)
      .first<{ name: string; mime_type: string }>();
  } catch (error) {
    logError("chat_source_file_error", {
      name: error instanceof Error ? error.name : "Unknown",
    });
    throw new Error(course ? "Could not load this Tutor Chat source." : "Could not load this private source.");
  }
  if (!file) notFound();
  let part: { content: string; locator: string | null } | null = null;
  let partUnavailable = false;
  if (chunk) {
    try {
      part = await db()
        .prepare("SELECT content, locator FROM chat_attachment_chunks WHERE id = ? AND attachment_id = ?")
        .bind(chunk, id)
        .first<{ content: string; locator: string | null }>();
    } catch (error) {
      logError("chat_source_chunk_error", {
        name: error instanceof Error ? error.name : "Unknown",
      });
      partUnavailable = true;
    }
    if (!partUnavailable && !part) notFound();
  }
  let locator: { page?: number; slide?: number; section?: string } = {};
  try {
    locator = JSON.parse(part?.locator || "{}");
  } catch {
    /* Older chunks may not have a locator. */
  }
  const label = locator.page
    ? `Page ${locator.page}`
    : locator.slide
      ? `Slide ${locator.slide}`
      : locator.section || "Source excerpt";
  const seconds = Number(t);
  const time = t && Number.isFinite(seconds) && seconds >= 0 && seconds <= 600 ? `#t=${seconds}` : "";
  const video = /\.(mp4|mov|webm)$/i.test(file.name);

  return (
    <main className="source-viewer" id="main-content">
      <div className="source-viewer-topbar">
        <a href={backHref} className="back-link">
          <ArrowLeft size={15} aria-hidden="true" />
          {backLabel}
        </a>
        <AppearanceControl />
      </div>

      <header className="source-viewer-header">
        <div style={{ minWidth: 0, flex: 1 }}>
          <span className="meta-pill">{badgeLabel}</span>
          <h1>{file.name}</h1>
        </div>
        <a href={`${src}?download=1`} className="button secondary small">
          <Download size={15} aria-hidden="true" />
          Download original
        </a>
      </header>

      {video && <video className="source-viewer-video" controls src={`${src}${time}`} />}

      {part && (
        <section className="source-viewer-card" aria-labelledby="source-locator">
          <div className="source-viewer-card-head">
            <span className="source-viewer-badge" id="source-locator">
              <FileText size={14} aria-hidden="true" />
              {label}
            </span>
          </div>
          <pre className="source-viewer-excerpt">{part.content}</pre>
        </section>
      )}

      {partUnavailable && (
        <section className="source-viewer-card" role="status">
          <p className="notice">
            This source excerpt is temporarily unavailable. You can still download the original file above.
          </p>
        </section>
      )}

      {!part && !partUnavailable && !video && (
        <div className="source-viewer-card">
          <p className="muted">Download the original file above to view its full contents.</p>
        </div>
      )}
    </main>
  );
}
