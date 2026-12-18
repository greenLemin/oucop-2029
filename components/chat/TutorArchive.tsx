"use client";

import { useEffect, useState } from "react";
import { Archive, ChevronDown, Trash2 } from "lucide-react";
import { getData, postData, messageFrom } from "@/components/finals/client";
import { ConfirmDialog } from "@/components/finals/ConfirmDialog";
import { deleteGuestTutorChat, getGuestTutorChat, listGuestTutorChats } from "@/lib/finals/guest-store";
import type { TutorMessage, TutorState, TutorSummary } from "@/lib/finals/types";

export function archivePlainText(message: TutorMessage) {
  const graded = message.graded;
  return [
    message.text || message.blocks?.map(({ text }) => text).join("\n"),
    graded && [graded.question.stem, ...graded.question.options, graded.feedback.rationale].join("\n"),
    ...(message.items ?? []).map((item) => [item.prompt, ...(item.options ?? []), item.reveal, item.explanation].filter(Boolean).join("\n")),
  ].filter(Boolean).join("\n\n");
}

export function archiveTranscript(chat: TutorState) {
  return chat.messages.map((message) =>
    (message.role === "student" ? "Student" : "Tutor") + "\n" + archivePlainText(message)
  ).join("\n\n").slice(-14000);
}

export function TutorArchive({
  course,
  signedIn,
  selectedId,
  disabled = false,
  onSelect,
  onDeleted,
}: {
  course: string;
  signedIn: boolean;
  selectedId?: string;
  disabled?: boolean;
  onSelect: (chat: TutorState) => void;
  onDeleted?: (id: string) => void;
}) {
  const [entries, setEntries] = useState<TutorSummary[]>([]);
  const [deleteTarget, setDeleteTarget] = useState<TutorSummary | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    const list = signedIn ? getData<{ chats: TutorSummary[] }>(course, { view: "chats" }).then(({ chats }) => chats)
      : listGuestTutorChats(course);
    void list.then((rows) => { if (active) setEntries(rows); })
      .catch((cause) => { if (active) setError(messageFrom(cause)); });
    return () => { active = false; };
  }, [course, signedIn]);

  async function read(id: string) {
    setBusy(true);
    setError("");
    try {
      const chat = signedIn ? await getData<TutorState>(course, { view: "chat", id }) : await getGuestTutorChat(id);
      if (!chat) throw new Error("This chat is no longer available.");
      onSelect(chat);
    } catch (cause) { setError(messageFrom(cause)); }
    finally { setBusy(false); }
  }

  async function remove(chat: TutorSummary) {
    setError("");
    if (signedIn) await postData(course, { action: "deleteChat", chatId: chat.id });
    else await deleteGuestTutorChat(chat.id);
    setEntries((current) => current.filter((item) => item.id !== chat.id));
    onDeleted?.(chat.id);
  }

  if (!entries.length && !error) return null;
  return (
    <>
      <details className="chat-archive-section" open={Boolean(selectedId)}>
        <summary className="chat-archive-summary">
          <Archive size={15} aria-hidden="true" />
          <span>Earlier tutor chats</span>
          {entries.length > 0 && <span className="chat-archive-count">{entries.length}</span>}
          <ChevronDown size={15} className="chat-archive-chevron" aria-hidden="true" />
        </summary>
        <div className="chat-archive-list">
          {error && <p className="chat-archive-error" role="alert">{error}</p>}
          {entries.map((chat) => (
            <div
              className={"chat-thread-row" + (chat.id === selectedId ? " is-active" : "")}
              key={chat.id}
            >
              <button
                type="button"
                disabled={busy || disabled}
                className="chat-thread-open"
                aria-current={chat.id === selectedId ? "page" : undefined}
                onClick={() => void read(chat.id)}
              >
                <span className="chat-thread-title">{chat.title}</span>
              </button>
              <div className="chat-thread-actions">
                <button
                  type="button"
                  className="chat-thread-action is-danger"
                  aria-label={`Delete ${chat.title}`}
                  title="Delete"
                  disabled={busy || disabled}
                  onClick={() => setDeleteTarget(chat)}
                >
                  <Trash2 size={14} aria-hidden="true" />
                </button>
              </div>
            </div>
          ))}
        </div>
      </details>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="Delete earlier chat?"
        message={deleteTarget ? `Delete “${deleteTarget.title}” and its saved messages?` : ""}
        confirmLabel="Delete"
        tone="danger"
        onClose={() => setDeleteTarget(null)}
        onConfirm={async () => {
          if (!deleteTarget) return;
          await remove(deleteTarget);
        }}
      />
    </>
  );
}
