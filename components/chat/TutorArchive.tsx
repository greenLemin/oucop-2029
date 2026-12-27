"use client";

import { useEffect, useRef, useState } from "react";
import { Archive, Trash2 } from "lucide-react";
import { useCitationDrawer } from "@/components/finals/citation-drawer-context";
import { getData, postData, messageFrom } from "@/components/finals/client";
import { ConfirmDialog, ModalDialog } from "@/components/finals/ConfirmDialog";
import { cleanSourceLabel } from "@/components/finals/Shared";
import { extractHighlightQuery } from "@/lib/finals/citation-navigation";
import type { TutorMessage, TutorState, TutorSummary } from "@/lib/finals/types";

function plainText(message: TutorMessage) {
  const graded = message.graded;
  return [
    message.text || message.blocks?.map(({ text }) => text).join("\n"),
    graded && [graded.question.stem, ...graded.question.options, graded.feedback.rationale].join("\n"),
    ...(message.items ?? []).map((item) => [item.prompt, ...item.options ?? [], item.reveal, item.explanation].filter(Boolean).join("\n")),
  ].filter(Boolean).join("\n\n");
}

function transcript(chat: TutorState) {
  return chat.messages.map((message) =>
    (message.role === "student" ? "Student" : "Tutor") + "\n" + plainText(message)
  ).join("\n\n").slice(-14000);
}

export function TutorArchive({ course, signedIn, onContinue }: { course: string; signedIn: boolean; onContinue: (context: string) => void }) {
  const { openCitation } = useCitationDrawer();
  const archiveTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [entries, setEntries] = useState<TutorSummary[]>([]);
  const [selected, setSelected] = useState<TutorState>();
  const [open, setOpen] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<TutorSummary | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    const list = signedIn
      ? getData<{ chats: TutorSummary[] }>(course, { view: "chats" }).then(({ chats }) => chats)
      : import("@/lib/finals/guest-store").then(({ listGuestTutorChats }) => listGuestTutorChats(course));
    void list.then((rows) => { if (active) setEntries(rows); })
      .catch((cause) => { if (active) setError(messageFrom(cause)); });
    return () => { active = false; };
  }, [course, signedIn]);

  async function read(id: string) {
    setBusy(true);
    setError("");
    try {
      const chat = signedIn
        ? await getData<TutorState>(course, { view: "chat", id })
        : await (await import("@/lib/finals/guest-store")).getGuestTutorChat(id);
      if (!chat) throw new Error("This chat is no longer available.");
      setSelected(chat);
    } catch (cause) { setError(messageFrom(cause)); }
    finally { setBusy(false); }
  }

  async function remove(chat: TutorSummary) {
    setBusy(true);
    setError("");
    try {
      if (signedIn) await postData(course, { action: "deleteChat", chatId: chat.id });
      else {
        const { deleteGuestTutorChat } = await import("@/lib/finals/guest-store");
        await deleteGuestTutorChat(chat.id);
      }
      setEntries((current) => current.filter((item) => item.id !== chat.id));
      if (entries.length === 1) setOpen(false);
    } catch (cause) {
      throw new Error(messageFrom(cause));
    } finally {
      setBusy(false);
    }
  }

  if (!entries.length && !error) return null;
  return <>
    <button ref={archiveTriggerRef} type="button" className="chat-status-btn" onClick={() => { setOpen(true); setSelected(undefined); }}><Archive size={16} aria-hidden="true" /> Earlier tutor chats</button>
    <ModalDialog
      open={open}
      title={selected?.title || "Earlier tutor chats"}
      onClose={() => { setOpen(false); setPendingDelete(null); }}
      wide
    >
      {error && <p role="alert">{error}</p>}
      {selected ? <>
        <button className="chat-btn-secondary" type="button" onClick={() => setSelected(undefined)}>All earlier chats</button>
        {selected.messages.map((message) => <article className="chat-archive-turn" key={message.id}>
          <strong>{message.role === "student" ? "You" : "Tutor"}</strong>
          <p>{plainText(message)}</p>
          {message.citations?.map(({ source, id, text }) => <details key={id}>
            <summary>{source.label}</summary>
            <p>{text}</p>
            <button
              type="button"
              className="text-link"
              onClick={(event) => {
                event.currentTarget.closest("dialog")?.close();
                setOpen(false);
                openCitation(
                  {
                    course,
                    documentId: source.documentId,
                    page: source.page ?? null,
                    label: cleanSourceLabel(source.label) || source.label,
                    excerpt: text?.trim() || undefined,
                    highlightQuery: extractHighlightQuery(text),
                  },
                  archiveTriggerRef.current,
                );
              }}
            >
              Open source
            </button>
          </details>)}
        </article>)}
        <button type="button" className="chat-btn-primary" onClick={() => { onContinue(transcript(selected)); setOpen(false); }}>Continue in a new chat</button>
      </> : entries.map((chat) => <div className="chat-thread-row" key={chat.id}>
        <button type="button" disabled={busy} className="chat-thread-open" onClick={() => void read(chat.id)}>{chat.title}</button>
        <button type="button" className="chat-icon-btn" aria-label={`Delete ${chat.title}`} disabled={busy} onClick={() => setPendingDelete(chat)}><Trash2 size={15} aria-hidden="true" /></button>
      </div>)}
    </ModalDialog>
    <ConfirmDialog
      open={Boolean(pendingDelete)}
      title="Delete saved chat?"
      message={pendingDelete ? `Delete “${pendingDelete.title}” and its saved messages?` : ""}
      confirmLabel="Delete"
      tone="danger"
      onClose={() => setPendingDelete(null)}
      onConfirm={async () => {
        if (!pendingDelete) return;
        await remove(pendingDelete);
      }}
    />
  </>;
}
