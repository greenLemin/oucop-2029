"use client";

import { useRef } from "react";
import type { RefObject } from "react";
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
import { useModalFocusTrap } from "@/hooks/use-modal-focus-trap";
import type { Model, Thread } from "./types";

const MOBILE_DRAWER_INERT_SELECTORS = [".skip-link"] as const;

type Props = {
  children?: React.ReactNode;
  backHref?: string;
  busy?: boolean;
  open: boolean;
  mobileOpen: boolean;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  threads: Thread[];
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
  returnFocusRef,
  onClose,
  threads,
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
  const sidebarRef = useRef<HTMLElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  useModalFocusTrap({
    active: mobileOpen,
    containerRef: sidebarRef,
    initialFocusRef: closeButton,
    returnFocusRef,
    onEscape: onClose,
    inertSelectors: MOBILE_DRAWER_INERT_SELECTORS,
  });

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
        ref={sidebarRef}
        id="chat-history"
        className={
          "chat-sidebar" +
          (open ? " is-open" : " is-collapsed") +
          (mobileOpen ? " is-mobile-open" : "")
        }
        role={mobileOpen ? "dialog" : undefined}
        aria-modal={mobileOpen || undefined}
        aria-label="Chats"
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
                    {t.pinned?<Pin size={13} role="img" aria-label="Pinned"/>:null} {t.title || "New chat"}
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
                  "chat-status-state " +
                  (verifiedCount > 0 ? "is-ready" : "is-warn")
                }
              >
                <span
                  className={
                    "chat-status-dot " +
                    (verifiedCount > 0 ? "is-ready" : "is-warn")
                  }
                  aria-hidden="true"
                />
                <span>{verifiedCount > 0 ? "Ready" : "Check"}</span>
              </span>
            </button>
          )}
        </div>
      </aside>
    </>
  );
}
