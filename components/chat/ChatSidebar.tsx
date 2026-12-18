"use client";

import { useEffect, useRef } from "react";
import {
  Activity,
  ArrowLeft,
  PanelLeftClose,
  Pencil,Pin,PinOff,
  Search,
  SquarePen,
  Trash2,
  X,
} from "lucide-react";
import { AppearanceControl } from "@/components/finals/Appearance";
import { ActionEmptyState, AsyncLoadingState } from "@/components/ui/async-state";
import type { Model, Thread } from "./types";

type Props = {
  children?: React.ReactNode;
  backHref?: string;
  busy?: boolean;
  open: boolean;
  mobileOpen: boolean;
  onClose: () => void;
  threads: Thread[];
  loadingThreads?: boolean;
  currentId?: string;
  search: string;
  onSearchChange: (value: string) => void;
  onNewChat: () => void;
  onOpenThread: (id: string) => void;
  onPin:(thread:Thread)=>void;
  onRequestRename: (thread: Thread) => void;
  onRequestDelete: (thread: Thread) => void;
  owner: boolean;
  models: Model[];
  onOpenModelStatus: () => void;
};

export function ChatSidebar({
  children, backHref, busy,
  open,
  mobileOpen,
  onClose,
  threads,
  loadingThreads = false,
  currentId,
  search,
  onSearchChange,
  onNewChat,
  onOpenThread,
  onPin,onRequestRename,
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
        <div
          className="chat-drawer-backdrop"
          aria-hidden="true"
          onClick={onClose}
        />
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
          if (mobileOpen && event.key === "Escape" && !event.defaultPrevented &&
            !event.currentTarget.querySelector(":popover-open")) {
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

        <button type="button" className="chat-new-btn" disabled={busy} onClick={onNewChat}>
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

        <nav className="chat-thread-list" aria-label="Chat history">
          {loadingThreads && threads.length === 0 ? (
            <AsyncLoadingState
              label={search.trim() ? "Searching chats…" : "Loading chats…"}
              compact
              lines={3}
            />
          ) : threads.length === 0 ? (
            <ActionEmptyState
              compact
              title={search.trim() ? "No matching chats" : "No saved chats yet"}
              description={
                search.trim()
                  ? "Try another keyword or clear your search."
                  : "Start a new chat to ask questions about your courses."
              }
              action={
                search.trim()
                  ? {
                      label: "Clear search",
                      onClick: () => onSearchChange(""),
                      variant: "secondary",
                    }
                  : {
                      label: "New chat",
                      onClick: onNewChat,
                      variant: "secondary",
                      disabled: busy,
                    }
              }
            />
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
                  className="chat-thread-open" disabled={busy}
                  aria-current={t.id === currentId ? "page" : undefined}
                  onClick={() => {
                    onOpenThread(t.id);
                    if (window.matchMedia("(max-width: 767px)").matches) {
                      onClose();
                    }
                  }}
                >
                  <span className="chat-thread-title">
                    {t.pinned?<Pin size={13} aria-label="Pinned"/>:null} {t.title || "New chat"}
                  </span>
                </button>
                <div className="chat-thread-actions">
                  <button type="button" className="chat-thread-action" disabled={busy} onClick={()=>onPin(t)}
                    aria-label={(t.pinned?"Unpin ":"Pin ")+t.title} title={t.pinned?"Unpin":"Pin"}>
                    {t.pinned?<PinOff size={14}/>:<Pin size={14}/>}
                  </button>
                  <button
                    type="button"
                    className="chat-thread-action" disabled={busy}
                    aria-label={"Rename " + (t.title || "chat")}
                    title="Rename"
                    onClick={() => onRequestRename(t)}
                  >
                    <Pencil size={14} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="chat-thread-action is-danger" disabled={busy}
                    aria-label={"Delete " + (t.title || "chat")}
                    title="Delete"
                    onClick={() => onRequestDelete(t)}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                  </button>
                </div>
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
                  "chat-status-dot " +
                  (verifiedCount > 0 ? "is-ready" : "is-warn")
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
