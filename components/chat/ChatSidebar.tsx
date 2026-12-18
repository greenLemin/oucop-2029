"use client";

import { useEffect, useRef, type RefObject } from "react";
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
import { handoffFocus } from "@/hooks/focus-handoff";
import type { Model, Thread } from "./types";

function outsideDialog(
  event: React.MouseEvent<HTMLDialogElement>,
  dialog: HTMLDialogElement,
) {
  const rect = dialog.getBoundingClientRect();
  return (
    event.clientX < rect.left ||
    event.clientX > rect.right ||
    event.clientY < rect.top ||
    event.clientY > rect.bottom
  );
}

type Props = {
  children?: React.ReactNode;
  backHref?: string;
  busy?: boolean;
  isMobile?: boolean;
  desktopCloseRef?: RefObject<HTMLButtonElement | null>;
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
  isMobile = false,
  desktopCloseRef,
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
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const pointerDownOutside = useRef(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (mobileOpen && !dialog.open) {
      dialog.showModal();
      return handoffFocus(closeButton);
    }
    if (!mobileOpen && dialog.open) {
      dialog.close();
    }
  }, [mobileOpen, isMobile]);

  const verifiedCount = models.filter((m) => m.status === "verified").length;

  const content = (
    <>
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
            ref={desktopCloseRef}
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
                    {t.pinned ? <><Pin size={13} aria-hidden="true" /><span className="sr-only">Pinned</span></> : null} {t.title || "New chat"}
                  </span>
                </button>
                <div className="chat-thread-actions">
                  <button type="button" className="chat-thread-action" disabled={busy} onClick={()=>onPin(t)}
                    aria-label={(t.pinned?"Unpin ":"Pin ")+t.title} title={t.pinned?"Unpin":"Pin"}>
                    {t.pinned?<PinOff size={14} aria-hidden="true"/>:<Pin size={14} aria-hidden="true"/>}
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
    </>
  );

  if (isMobile) {
    return (
      <dialog
        ref={dialogRef}
        id="chat-history"
        className={
          "chat-sidebar chat-sidebar-dialog" +
          (mobileOpen ? " is-mobile-open" : "")
        }
        aria-label="Chats"
        closedby="any"
        onKeyDown={(event) => {
          if (
            event.key !== "Tab" ||
            event.currentTarget.querySelector(":popover-open")
          ) {
            return;
          }
          const focusables = Array.from(
            event.currentTarget.querySelectorAll<HTMLElement>(
              'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
            ),
          ).filter((el) => el.offsetParent !== null || el.getClientRects().length > 0);
          if (!focusables.length) return;
          const first = focusables[0];
          const last = focusables[focusables.length - 1];
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last.focus({ preventScroll: true });
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus({ preventScroll: true });
          }
        }}
        onCancel={(event) => {
          if (event.currentTarget.querySelector(":popover-open")) {
            event.preventDefault();
          }
        }}
        onClose={() => {
          if (mobileOpen) onClose();
        }}
        onPointerDown={(event) => {
          const el = dialogRef.current;
          pointerDownOutside.current = Boolean(
            el && el.open && outsideDialog(event, el),
          );
        }}
        onClick={(event) => {
          const el = dialogRef.current;
          if (
            el &&
            el.open &&
            pointerDownOutside.current &&
            outsideDialog(event, el)
          ) {
            onClose();
          }
          pointerDownOutside.current = false;
        }}
      >
        {content}
      </dialog>
    );
  }

  return (
    <aside
      id="chat-history"
      className={"chat-sidebar" + (open ? " is-open" : " is-collapsed")}
      aria-label="Chats"
    >
      {content}
    </aside>
  );
}
