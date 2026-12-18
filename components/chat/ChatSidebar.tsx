"use client";

import { useEffect, useRef } from "react";
import {
  Activity,
  ArrowLeft,
  PanelLeftClose,
  Ellipsis,
  Pencil,
  Pin,
  PinOff,
  Search,
  SquarePen,
  Trash2,
  X,
} from "lucide-react";
import { useAnchoredPopover } from "./popover";
import { AppearanceControl } from "@/components/finals/Appearance";
import type { Model, Thread } from "./types";

type Props = {
  children?: React.ReactNode;
  backHref?: string;
  busy?: boolean;
  open: boolean;
  mobileOpen: boolean;
  onClose: () => void;
  threads: Thread[];
  currentId?: string;
  search: string;
  onSearchChange: (value: string) => void;
  onNewChat: () => void;
  onOpenThread: (id: string) => void;
  onPin: (thread: Thread) => void;
  onRequestRename: (thread: Thread) => void;
  onRequestDelete: (thread: Thread) => void;
  owner: boolean;
  models: Model[];
  onOpenModelStatus: () => void;
};

export function ChatSidebar({
  children,
  backHref,
  busy,
  open,
  mobileOpen,
  onClose,
  threads,
  currentId,
  search,
  onSearchChange,
  onNewChat,
  onOpenThread,
  onPin,
  onRequestRename,
  onRequestDelete,
  owner,
  models,
  onOpenModelStatus,
}: Props) {
  const closeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (mobileOpen) closeButton.current?.focus();
  }, [mobileOpen]);

  const verifiedCount = models.filter((m) => m.status === "verified").length;

  return (
    <>
      {mobileOpen && (
        <div className="chat-drawer-backdrop" aria-hidden="true" onClick={onClose} />
      )}
      <aside
        id="chat-history"
        className={
          "chat-sidebar" +
          (open ? " is-open" : " is-collapsed") +
          (mobileOpen ? " is-mobile-open" : "")
        }
        role={mobileOpen ? "dialog" : undefined}
        aria-modal={mobileOpen || undefined}
        aria-label="Chats"
        onKeyDown={(event) => {
          if (
            mobileOpen &&
            event.key === "Escape" &&
            !event.defaultPrevented &&
            !event.currentTarget.querySelector(":popover-open")
          ) {
            event.preventDefault();
            onClose();
          }
        }}
      >
        <div className="chat-sidebar-top">
          {/* Plain <a> avoids Vinext 1.0.0-beta.5 <Link href="/"> RSC prefetch TypeError */}
          <a href={backHref ?? "/"} className="chat-back">
            <ArrowLeft size={16} aria-hidden="true" />
            <span>{backHref ? "Back to course" : "Study desk"}</span>
          </a>
          <button
            type="button"
            className="chat-icon-btn chat-sidebar-close-mobile"
            ref={closeButton}
            aria-label="Close sidebar"
            onClick={onClose}
          >
            <X size={18} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="chat-icon-btn chat-sidebar-close-desktop"
            aria-label="Hide sidebar"
            title="Hide sidebar"
            onClick={onClose}
          >
            <PanelLeftClose size={18} aria-hidden="true" />
          </button>
        </div>

        <button
          type="button"
          className="chat-new-btn"
          disabled={busy}
          onClick={onNewChat}
        >
          <SquarePen size={16} aria-hidden="true" />
          <span>New chat</span>
        </button>

        <div className="chat-search-wrap">
          <Search size={15} className="chat-search-icon" aria-hidden="true" />
          <input
            type="search"
            aria-label="Search chats"
            placeholder="Search chats"
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
          />
        </div>

        <div className="chat-history-label">Chats</div>
        <nav className="chat-thread-list" aria-label="Chat history">
          {threads.length === 0 ? (
            <p className="chat-sidebar-empty">
              {search.trim() ? "No matching chats." : "No saved chats yet."}
            </p>
          ) : (
            threads.map((t) => (
              <div
                className={
                  "chat-thread-row" + (t.id === currentId ? " is-active" : "")
                }
                key={t.id}
              >
                <button
                  type="button"
                  className="chat-thread-open"
                  disabled={busy}
                  aria-current={t.id === currentId ? "page" : undefined}
                  onClick={() => {
                    onOpenThread(t.id);
                    if (window.matchMedia("(max-width: 767px)").matches) {
                      onClose();
                    }
                  }}
                >
                  <span className="chat-thread-title">
                    {t.pinned ? <Pin size={13} aria-label="Pinned" /> : null}{" "}
                    {t.title || "New chat"}
                  </span>
                </button>
                <ThreadMenu
                  thread={t}
                  busy={busy}
                  onPin={onPin}
                  onRequestRename={onRequestRename}
                  onRequestDelete={onRequestDelete}
                />
              </div>
            ))
          )}
        </nav>

        <div className="chat-sidebar-footer">
          {children}
          <AppearanceControl placement="top" align="start" variant="sidebar" />
          {owner && (
            <button
              type="button"
              className="chat-status-btn"
              onClick={onOpenModelStatus}
            >
              <Activity size={15} aria-hidden="true" />
              <span>Model status</span>
              <span
                className={
                  "chat-status-dot " + (verifiedCount > 0 ? "is-ready" : "is-warn")
                }
                aria-hidden="true"
              />
            </button>
          )}
        </div>
      </aside>
    </>
  );
}

function ThreadMenu({
  thread: t,
  busy,
  onPin,
  onRequestRename,
  onRequestDelete,
}: Pick<Props, "busy" | "onPin" | "onRequestRename" | "onRequestDelete"> & {
  thread: Thread;
}) {
  const { id, triggerRef, popoverRef, open, close } = useAnchoredPopover("end");
  return (
    <div className="chat-thread-actions">
      <button
        type="button"
        ref={triggerRef}
        popoverTarget={id}
        aria-label={"Options for " + t.title}
        aria-expanded={open}
        disabled={busy}
        className="chat-thread-action"
      >
        <Ellipsis size={17} />
      </button>
      <div
        ref={popoverRef}
        id={id}
        popover="auto"
        className="chat-popover chat-thread-menu"
        data-align="end"
      >
        <button
          type="button"
          className="chat-menu-item"
          onClick={() => {
            close();
            onPin(t);
          }}
        >
          {t.pinned ? <PinOff size={15} /> : <Pin size={15} />}
          {t.pinned ? "Unpin" : "Pin"}
        </button>
        <button
          type="button"
          className="chat-menu-item"
          onClick={() => {
            close();
            onRequestRename(t);
          }}
        >
          <Pencil size={15} />
          Rename
        </button>
        <button
          type="button"
          className="chat-menu-item is-danger"
          onClick={() => {
            close();
            onRequestDelete(t);
          }}
        >
          <Trash2 size={15} />
          Delete
        </button>
      </div>
    </div>
  );
}
