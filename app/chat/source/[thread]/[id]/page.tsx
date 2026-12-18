import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ArrowLeft, Download, FileText } from "lucide-react";
import { getAccount } from "@/app/account";
import { AppearanceControl } from "@/components/finals/Appearance";
import { chatAllowed } from "@/lib/chat/access";
import { db } from "@/lib/finals/db";

export const dynamic = "force-dynamic";
type Props = {
  params: Promise<{ thread: string; id: string }>;
  searchParams: Promise<{ chunk?: string; t?: string }>;
};

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const user = await getAccount();
  if (!user || !chatAllowed(user)) return { title: "Private Source" };
  const { thread, id } = await params;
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
  const user = await getAccount();
  if (!user || !chatAllowed(user)) notFound();
  const { thread, id } = await params;
  const { chunk, t } = await searchParams;
  const file = await db()
    .prepare(
      "SELECT a.name, a.mime_type FROM chat_attachments a JOIN chat_threads t ON t.id = a.thread_id WHERE a.id = ? AND a.thread_id = ? AND a.user_id = ? AND t.owner_id = ?",
    )
    .bind(id, thread, user.userId, user.userId)
    .first<{ name: string; mime_type: string }>();
  if (!file) notFound();
  const part = chunk
    ? await db()
        .prepare("SELECT content, locator FROM chat_attachment_chunks WHERE id = ? AND attachment_id = ?")
        .bind(chunk, id)
        .first<{ content: string; locator: string | null }>()
    : null;
  if (chunk && !part) notFound();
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
  const src = `/api/chat/threads/${encodeURIComponent(thread)}/attachments/${encodeURIComponent(id)}`;
  const seconds = Number(t);
  const time = t && Number.isFinite(seconds) && seconds >= 0 && seconds <= 600 ? `#t=${seconds}` : "";
  const video = /\.(mp4|mov|webm)$/i.test(file.name);

  return (
    <main className="source-viewer" id="main-content">
      <div className="source-viewer-topbar">
        <a href="/chat" className="back-link">
          <ArrowLeft size={15} aria-hidden="true" />
          Back to Study Chat
        </a>
        <AppearanceControl />
      </div>

      <header className="source-viewer-header">
        <div style={{ minWidth: 0, flex: 1 }}>
          <span className="meta-pill">Private source</span>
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

      {!part && !video && (
        <div className="source-viewer-card">
          <p className="muted">Download the original file above to view its full contents.</p>
        </div>
      )}
    </main>
  );
}
