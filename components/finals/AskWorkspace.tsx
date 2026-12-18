"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Menu, PanelLeftClose, PanelLeftOpen, Search, SquarePen, Trash2, X } from "lucide-react";
import { handoffFocus } from "@/hooks/focus-handoff";
import type { TutorSummary } from "@/lib/finals/types";
import { dateLabel } from "./client";
import styles from "./AskWorkspace.module.css";

export function AskWorkspace({
  course,
  ownerChat = false,
  current,
  chats,
  filter,
  busy,
  children,
  composer,
  onFilter,
  onOpen,
  onNew,
  onDelete,
}: {
  course: string;
  ownerChat?: boolean;
  current?: TutorSummary;
  chats: TutorSummary[];
  filter: string;
  busy: boolean;
  children: ReactNode;
  composer: ReactNode;
  onFilter: (value: string) => void;
  onOpen: (chat: TutorSummary) => void;
  onNew: () => void;
  onDelete: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const hideSidebarRef = useRef<HTMLButtonElement>(null);
  const showSidebarRef = useRef<HTMLButtonElement>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);

  useEffect(() => {
    const desktop = window.matchMedia("(min-width: 54rem)");
    const closeOnDesktop = () => {
      if (desktop.matches) dialog.current?.close();
    };
    desktop.addEventListener("change", closeOnDesktop);
    return () => desktop.removeEventListener("change", closeOnDesktop);
  }, []);

  const matching = chats.filter(({ title }) =>
    title.toLowerCase().includes(filter.trim().toLowerCase()),
  );

  const history = (
    <>
      <button
        className={styles.newChat}
        type="button"
        disabled={busy}
        onClick={() => {
          dialog.current?.close();
          onNew();
        }}
      >
        <SquarePen size={16} aria-hidden="true" />
        <span>New chat</span>
      </button>
      {chats.length > 0 && (
        <label className={styles.search}>
          <Search size={15} aria-hidden="true" />
          <span className="sr-only">Search conversations</span>
          <input
            type="search"
            placeholder="Search conversations"
            value={filter}
            onChange={(event) => onFilter(event.target.value)}
          />
        </label>
      )}
      <div className={styles.historyScroll}>
        {matching.length ? (
          <ul className={styles.historyList}>
            {matching.map((chat) => (
              <li key={chat.id}>
                <button
                  type="button"
                  title={chat.title}
                  disabled={busy}
                  aria-current={chat.id === current?.id ? "true" : undefined}
                  onClick={() => {
                    dialog.current?.close();
                    onOpen(chat);
                  }}
                >
                  <strong>{chat.title || "New chat"}</strong>
                  <small>{dateLabel(chat.updatedAt)}</small>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className={styles.emptyHistory}>
            {chats.length ? "No matching chats." : "Your conversations will appear here."}
          </p>
        )}
      </div>
    </>
  );

  return (
    <div
      className={styles.shell + (sidebarOpen ? "" : " " + styles.isCollapsed)}
      data-owner-chat={ownerChat ? "true" : undefined}
      data-course={course}
    >
      <aside className={styles.sidebar} aria-label="Chat history">
        <div className={styles.sidebarTop}>
          <h2>Conversations</h2>
          <button
            ref={hideSidebarRef}
            type="button"
            className={styles.iconButton}
            aria-label="Hide sidebar"
            title="Hide sidebar"
            onClick={() => {
              setSidebarOpen(false);
              handoffFocus(showSidebarRef);
            }}
          >
            <PanelLeftClose size={17} aria-hidden="true" />
          </button>
        </div>
        {history}
      </aside>

      <dialog
        className={styles.historyDialog}
        aria-label="Chat history"
        closedby="any"
        ref={dialog}
        onClick={(event) => {
          if (event.target === event.currentTarget) event.currentTarget.close();
        }}
      >
        <div className={styles.dialogContent}>
          <div className={styles.dialogHeading}>
            <h2>Conversations</h2>
            <button
              className={styles.iconButton}
              type="button"
              aria-label="Close chat history"
              onClick={() => dialog.current?.close()}
            >
              <X size={18} aria-hidden="true" />
            </button>
          </div>
          {history}
        </div>
      </dialog>

      <section className={styles.main} aria-label="Course study chat">
        <header className={styles.bar}>
          <div className={styles.barLeft}>
            <button
              className={styles.historyToggleMobile + " " + styles.iconButton}
              type="button"
              aria-label="Open chat history"
              onClick={() => dialog.current?.showModal()}
            >
              <Menu size={18} aria-hidden="true" />
            </button>
            {!sidebarOpen && (
              <button
                ref={showSidebarRef}
                className={styles.historyToggleDesktop + " " + styles.iconButton}
                type="button"
                aria-label="Show sidebar"
                title="Show sidebar"
                onClick={() => {
                  setSidebarOpen(true);
                  handoffFocus(hideSidebarRef);
                }}
              >
                <PanelLeftOpen size={17} aria-hidden="true" />
              </button>
            )}
            <p className={styles.identityTitle} title={current?.title || "New conversation"}>
              {current?.title || "New conversation"}
            </p>
          </div>

          <div className={styles.barRight}>
            {current && (
              <button
                className={styles.iconButton + " " + styles.iconButtonDanger}
                type="button"
                aria-label="Delete current chat"
                title="Delete chat"
                disabled={busy}
                onClick={onDelete}
              >
                <Trash2 size={16} aria-hidden="true" />
              </button>
            )}
          </div>
        </header>
        {children}
        {composer}
      </section>
    </div>
  );
}
