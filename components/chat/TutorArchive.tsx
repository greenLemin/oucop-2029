"use client";

import { useEffect, useState } from "react";
import { Archive, Trash2 } from "lucide-react";
import { getData, postData, messageFrom } from "@/components/finals/client";
import { ModalDialog } from "@/components/finals/ConfirmDialog";
import {
  deleteGuestTutorChat,
  getGuestTutorChat,
  listGuestTutorChats,
} from "@/lib/finals/guest-store";
import { sourceLink } from "@/lib/finals/links";
import type {
  TutorMessage,
  TutorState,
  TutorSummary,
} from "@/lib/finals/types";

function plainText(message: TutorMessage) {
  const graded = message.graded;
  return [
    message.text || message.blocks?.map(({ text }) => text).join("\n"),
    graded &&
      [
        graded.question.stem,
        ...graded.question.options,
        graded.feedback.rationale,
      ].join("\n"),
    ...(message.items ?? []).map((item) =>
      [item.prompt, ...(item.options ?? []), item.reveal, item.explanation]
        .filter(Boolean)
        .join("\n"),
    ),
  ]
    .filter(Boolean)
    .join("\n\n");
}

function transcript(chat: TutorState) {
  return chat.messages
    .map(
      (message) =>
        (message.role === "student" ? "Student" : "Tutor") +
        "\n" +
        plainText(message),
    )
    .join("\n\n")
    .slice(-14000);
}

export function TutorArchive({
  course,
  signedIn,
  onContinue,
}: {
  course: string;
  signedIn: boolean;
  onContinue: (context: string) => void;
}) {
  const [entries, setEntries] = useState<TutorSummary[]>([]);
  const [selected, setSelected] = useState<TutorState>();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    const list = signedIn
      ? getData<{ chats: TutorSummary[] }>(course, { view: "chats" }).then(
          ({ chats }) => chats,
        )
      : listGuestTutorChats(course);
    void list
      .then((rows) => {
        if (active) setEntries(rows);
      })
      .catch((cause) => {
        if (active) setError(messageFrom(cause));
      });
    return () => {
      active = false;
    };
  }, [course, signedIn]);

  async function read(id: string) {
    setBusy(true);
    setError("");
    try {
      const chat = signedIn
        ? await getData<TutorState>(course, { view: "chat", id })
        : await getGuestTutorChat(id);
      if (!chat) throw new Error("This chat is no longer available.");
      setSelected(chat);
    } catch (cause) {
      setError(messageFrom(cause));
    } finally {
      setBusy(false);
    }
  }

  async function remove(chat: TutorSummary) {
    if (!window.confirm(`Delete “${chat.title}” and its saved messages?`))
      return;
    setBusy(true);
    setError("");
    try {
      if (signedIn)
        await postData(course, { action: "deleteChat", chatId: chat.id });
      else await deleteGuestTutorChat(chat.id);
      setEntries((current) => current.filter((item) => item.id !== chat.id));
      if (entries.length === 1) setOpen(false);
    } catch (cause) {
      setError(messageFrom(cause));
    } finally {
      setBusy(false);
    }
  }

  if (!entries.length && !error) return null;
  return (
    <>
      <button
        type="button"
        className="chat-status-btn"
        onClick={() => {
          setOpen(true);
          setSelected(undefined);
        }}
      >
        <Archive size={16} /> Earlier tutor chats
      </button>
      <ModalDialog
        open={open}
        title={selected?.title || "Earlier tutor chats"}
        onClose={() => setOpen(false)}
        wide
      >
        {error && <p role="alert">{error}</p>}
        {selected ? (
          <>
            <button
              className="chat-btn-secondary"
              type="button"
              onClick={() => setSelected(undefined)}
            >
              All earlier chats
            </button>
            {selected.messages.map((message) => (
              <article className="chat-archive-turn" key={message.id}>
                <strong>{message.role === "student" ? "You" : "Tutor"}</strong>
                <p>{plainText(message)}</p>
                {message.citations?.map(({ source, id, text }) => (
                  <details key={id}>
                    <summary>{source.label}</summary>
                    <p>{text}</p>
                    <a
                      className="text-link"
                      href={sourceLink(course, source)}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Open source
                    </a>
                  </details>
                ))}
              </article>
            ))}
            <button
              type="button"
              className="chat-btn-primary"
              onClick={() => {
                onContinue(transcript(selected));
                setOpen(false);
              }}
            >
              Continue in a new chat
            </button>
          </>
        ) : (
          entries.map((chat) => (
            <div className="chat-thread-row" key={chat.id}>
              <button
                type="button"
                disabled={busy}
                className="chat-thread-open"
                onClick={() => void read(chat.id)}
              >
                {chat.title}
              </button>
              <button
                type="button"
                className="chat-icon-btn"
                aria-label={`Delete ${chat.title}`}
                disabled={busy}
                onClick={() => void remove(chat)}
              >
                <Trash2 size={15} />
              </button>
            </div>
          ))
        )}
      </ModalDialog>
    </>
  );
}
